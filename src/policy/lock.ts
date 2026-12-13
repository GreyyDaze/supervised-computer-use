import fs from "node:fs"
import path from "node:path"
import { LOCK_FILE, POLICY_LOCK_DIR } from "./paths.ts"

// Resolved per call so adapters and tests can override the directory at runtime.
function lockDir(): string {
  return process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR ?? POLICY_LOCK_DIR
}

function lockFile(): string {
  return process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR
    ? path.join(lockDir(), "session.lock")
    : LOCK_FILE
}

export interface LockRecord {
  sessionID: string
  /** Process that owns the lock. 0 when the owner is not a long-lived process (CLI). */
  pid: number
  acquiredAt: string
  /** Hard expiry. Required when pid is 0, optional otherwise. */
  expiresAt?: string
}

export interface AcquireOptions {
  /** Owning process. Defaults to this process. Pass 0 for a short-lived CLI. */
  pid?: number
  /** Lifetime in ms. Required when pid is 0. */
  ttlMs?: number
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** A lock is stale when it has expired, or when its owner process is gone.
 *  A lock with no owner process and no expiry is always stale. */
export function isStale(record: LockRecord, now = Date.now()): boolean {
  if (record.expiresAt) {
    const expires = Date.parse(record.expiresAt)
    if (!Number.isFinite(expires) || expires <= now) return true
    return record.pid > 0 ? !pidAlive(record.pid) : false
  }
  return !pidAlive(record.pid)
}

export function read(): LockRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(lockFile(), "utf8"))
    if (!parsed || typeof parsed !== "object") return undefined
    const record = parsed as Partial<LockRecord>
    if (typeof record.sessionID !== "string") return undefined
    return {
      sessionID: record.sessionID,
      pid: typeof record.pid === "number" ? record.pid : 0,
      acquiredAt: typeof record.acquiredAt === "string" ? record.acquiredAt : "",
      ...(typeof record.expiresAt === "string" ? { expiresAt: record.expiresAt } : {}),
    }
  } catch {
    return undefined
  }
}

/** The current lock, or undefined when there is none or it is stale. Never writes. */
export function active(): LockRecord | undefined {
  const record = read()
  return record && !isStale(record) ? record : undefined
}

/** Removes a stale lock. Returns the record that was cleared, if any. */
export function clearStale(): LockRecord | undefined {
  const record = read()
  if (record && isStale(record)) {
    try {
      fs.unlinkSync(lockFile())
    } catch {
      // Already cleared by another process.
    }
    return record
  }
  return undefined
}

/** Re-entrant for the same session; refuses a different session with the holder named.
 *  The lock file is created exclusively, so two processes cannot both win. */
export function acquire(sessionID: string, options: AcquireOptions = {}): LockRecord {
  const pid = options.pid ?? process.pid
  if (pid <= 0 && !options.ttlMs) {
    throw new Error("A lock without an owner process needs a ttlMs.")
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    clearStale()
    const existing = read()
    if (existing && existing.sessionID !== sessionID) {
      throw new Error(
        `Computer use is already in use by session ${existing.sessionID}. Release that session first.`,
      )
    }
    if (existing) return existing

    const now = Date.now()
    const record: LockRecord = {
      sessionID,
      pid,
      acquiredAt: new Date(now).toISOString(),
      ...(options.ttlMs ? { expiresAt: new Date(now + options.ttlMs).toISOString() } : {}),
    }
    fs.mkdirSync(lockDir(), { recursive: true })
    try {
      fs.writeFileSync(lockFile(), JSON.stringify(record, null, 2), { encoding: "utf8", flag: "wx" })
      return record
    } catch (error) {
      // Another process created the lock between our read and write: re-check the holder.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
  }
  const holder = read()
  throw new Error(
    `Computer use is already in use by session ${holder?.sessionID ?? "unknown"}. Release that session first.`,
  )
}

export function release(sessionID: string): void {
  const record = read()
  if (!record || record.sessionID !== sessionID) return
  try {
    fs.unlinkSync(lockFile())
  } catch {
    // Already gone.
  }
}
