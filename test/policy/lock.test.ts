import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { acquire, active, clearStale, read, release } from "../../src/plugin/lock.ts"

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-lock-test-"))
}

test("acquire is re-entrant for the same session", () => {
  process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = tempDir()
  const first = acquire("session-a")
  const second = acquire("session-a")
  assert.equal(first.sessionID, "session-a")
  assert.equal(second.sessionID, "session-a")
  assert.equal(read()?.sessionID, "session-a")
})

test("a different session is refused with the holder named", () => {
  process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = tempDir()
  acquire("session-a")
  assert.throws(
    () => acquire("session-b"),
    (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /session-a/)
      return true
    },
  )
})

test("release only works for the holder", () => {
  process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = tempDir()
  acquire("session-a")
  release("session-b")
  assert.equal(read()?.sessionID, "session-a")
  release("session-a")
  assert.equal(read(), undefined)
})

test("a lock from a dead process is cleared as stale", () => {
  const dir = tempDir()
  process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = dir
  fs.writeFileSync(
    path.join(dir, "session.lock"),
    JSON.stringify({ sessionID: "dead", pid: 999_999, acquiredAt: "2026-01-01T00:00:00Z" }),
  )
  clearStale()
  assert.equal(read(), undefined)
})

test("a CLI lock with no owner process stays held until it expires", () => {
  process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = tempDir()
  acquire("cli", { pid: 0, ttlMs: 60_000 })
  assert.equal(clearStale(), undefined)
  assert.equal(active()?.sessionID, "cli")
  assert.throws(() => acquire("other"), /session cli/)
})

test("an expired lock is stale even if its owner is alive", () => {
  const dir = tempDir()
  process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = dir
  fs.writeFileSync(
    path.join(dir, "session.lock"),
    JSON.stringify({ sessionID: "old", pid: process.pid, acquiredAt: "", expiresAt: "2020-01-01T00:00:00Z" }),
  )
  assert.equal(active(), undefined)
  assert.equal(acquire("new").sessionID, "new")
})

test("a lock without an owner process requires an expiry", () => {
  process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = tempDir()
  assert.throws(() => acquire("cli", { pid: 0 }), /ttlMs/)
})

test("a lock file written by another live process blocks acquire", () => {
  const dir = tempDir()
  process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = dir
  fs.writeFileSync(
    path.join(dir, "session.lock"),
    JSON.stringify({ sessionID: "racer", pid: process.ppid, acquiredAt: "" }),
  )
  assert.throws(() => acquire("me"), /session racer/)
})
