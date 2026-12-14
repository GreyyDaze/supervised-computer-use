/**
 * Session lifecycle: arm the global Esc stop, hide other apps, restore on end.
 *
 * The state lives here so the tool modules only ask simple questions
 * (is a session active, was it stopped, which apps are hidden).
 */
import type { NativeBridge } from "./bridge.ts"
import { appsToHide, auditCore, loadPolicy, sessionKey, type AppInfo, type Policy } from "./security.ts"
import { revokeSession } from "../policy/index.ts"

const HIDE_OTHERS = process.env.COMPUTER_USE_HIDE_OTHERS !== "0"
let activeKey: string | undefined
let stoppedKey: string | undefined
let hidden: number[] = []

export function activeSessionKey(): string | undefined {
  return activeKey
}

export function isStoppedSession(key: string | undefined): boolean {
  return !!key && key === stoppedKey
}

export function hiddenAppCount(): number {
  return hidden.length
}

/** First gated call of a newly approved session: resume input, arm Esc, hide other apps. */
export async function beginSession(bridge: NativeBridge, policy: Policy): Promise<void> {
  const key = sessionKey(policy)
  if (!key || key === activeKey) return
  await endSession(bridge, "new_session")
  activeKey = key
  let escStop: unknown = "skipped_in_dry_run"
  if (!policy.dryRun) {
    try {
      await bridge.call("resume")
      escStop = await bridge.call("set_stop_armed", { armed: true })
    } catch (error) {
      escStop = { error: error instanceof Error ? error.message : String(error) }
    }
  }
  let hiddenNow: number[] = []
  // Dry-run promises no desktop changes, so it does not hide apps either.
  if (HIDE_OTHERS && !policy.dryRun) {
    try {
      // The host is the terminal/IDE the agent runs in (several when the agent runs in a background service).
      const host = await bridge.call<{ pid?: number; apps?: Array<{ pid: number }> }>("host_app")
      const hostPids = host.apps?.map((app) => app.pid) ?? (host.pid === undefined ? [] : [host.pid])
      const list = await bridge.call<{ apps: Array<AppInfo & { pid: number }> }>("list_apps")
      const result = await bridge.call<{ hidden: number[] }>("hide_apps", {
        pids: appsToHide(list.apps, policy.grants, hostPids),
      })
      hiddenNow = result.hidden
    } catch (error) {
      auditCore({ kind: "error", method: "hide_apps", message: error instanceof Error ? error.message : String(error) })
    }
  }
  hidden = hiddenNow
  auditCore({ kind: "session_start", sessionID: policy.sessionID, hiddenApps: hiddenNow.length, escStop })
}

/** Disarm Esc and bring back every app this session hid. */
export async function endSession(bridge: NativeBridge, reason: string): Promise<void> {
  if (!activeKey) return
  activeKey = undefined
  const pids = hidden
  hidden = []
  if (bridge.running) {
    await bridge.call("set_stop_armed", { armed: false }).catch(() => undefined)
    if (pids.length) await bridge.call("unhide_apps", { pids }).catch(() => undefined)
  }
  auditCore({ kind: "session_end", reason, restoredApps: pids.length })
}

/** Bring back hidden apps early (before a final focus check). */
export async function restoreHiddenApps(bridge: NativeBridge): Promise<void> {
  const pids = hidden
  if (!pids.length) return
  await bridge.call("unhide_apps", { pids })
  if (hidden === pids) hidden = []
}

/** Wire the Esc event, the release watcher and the exit handlers. */
export function installSessionLifecycle(bridge: NativeBridge): void {
  // The user pressed Esc: the helper has already blocked input. End the session
  // for good: revoke its grants and lock so nothing runs until a new approval.
  bridge.onEvent = (event) => {
    if (event.event !== "user_stop") return
    const policy = loadPolicy()
    stoppedKey = sessionKey(policy) ?? activeKey
    if (policy.sessionID) revokeSession(policy.sessionID)
    auditCore({ kind: "user_stop", sessionID: policy.sessionID, at: event.at })
    void endSession(bridge, "user_stop")
  }

  // Notice a release (computer_ctl_release, CLI --release, lock expiry) and restore hidden apps.
  const watcher = setInterval(() => {
    if (!activeKey) return
    if (sessionKey(loadPolicy()) !== activeKey) void endSession(bridge, "session_released")
  }, 1500)
  watcher.unref()

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void endSession(bridge, "server_exit").finally(() => process.exit(0))
    })
  }
}
