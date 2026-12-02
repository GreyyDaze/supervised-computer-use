import { appendAudit, readAudit } from "./audit.ts"
import * as lock from "./lock.ts"
import { setTask, setTargets } from "./task.ts"
import {
  addGrants,
  checkApps,
  grantsForSession,
  loadGrants,
  makeGrants,
  refusedApps,
  saveGrants,
  withoutSession,
  type Grant,
} from "./permissions.ts"

export type { ControlLevel, Grant } from "./permissions.ts"
export {
  clarifyTaskItem, continueTask, expectItemClarification, markTaskReleased, setTask, setTargets,
  startNewBudget, taskFor, taskStartedAt, taskStateFor,
} from "./task.ts"
export {
  BUDGET_LIMITS, budgetFor, clearTaskBudget, describeBudget, parseBudgetArgs, setBudget,
  type Budget,
} from "./budget.ts"
export type { LockRecord } from "./lock.ts"

export interface AccessRequest {
  sessionID: string
  apps: string[]
  extras?: string[]
  /** How the human approved: recorded on each grant and in the audit log. */
  approvedVia?: string
  /** The user's request in their own words; decides what text the model may read. */
  task?: string
  /** Items the task explicitly names. Empty means no user item may be opened or read. */
  targets?: string[]
}

/** Who owns the lock. Adapters that live as long as the agent keep the default
 *  (this process). A short-lived CLI passes `{ pid: 0, ttlMs }`. */
export type LockOwner = lock.AcquireOptions

/**
 * Clears a stale lock and drops the grants of the session that held it,
 * so a crashed session cannot leave approvals behind.
 */
export function clearStaleSession(): { cleared: boolean; sessionID?: string } {
  const stale = lock.clearStale()
  if (!stale) return { cleared: false }
  saveGrants(withoutSession(loadGrants(), stale.sessionID))
  appendAudit({ kind: "release", sessionID: stale.sessionID, detail: { reason: "stale_lock" } })
  return { cleared: true, sessionID: stale.sessionID }
}

/**
 * Portable policy operations. Adapters own the human prompt; this module
 * owns decision state, the lock, and the audit trail. No agent imports here.
 */
export function checkAccess(request: AccessRequest) {
  const grants = loadGrants()
  const result = checkApps(request.apps, grants, request.sessionID)
  return {
    ...result,
    lock: lock.active() ?? null,
    alreadyGranted: grantsForSession(grants, request.sessionID).map((grant) => grant.app),
  }
}

export function grantAccess(request: AccessRequest, owner: LockOwner = {}) {
  const refused = refusedApps(request.apps)
  if (refused.length > 0) {
    auditDecision("deny", request.sessionID, { apps: request.apps, reason: "password_manager", refused })
    throw new Error(
      `Refused: ${refused.map((item) => `${item.app} (${item.reason})`).join("; ")}`,
    )
  }
  // Take the lock first. If another session holds it, this throws and no grant is written.
  clearStaleSession()
  const record = lock.acquire(request.sessionID, owner)
  const extras = request.extras ?? []
  const { missing, warnings } = checkApps(request.apps, loadGrants(), request.sessionID)
  const approvedVia = request.approvedVia ?? "unspecified"
  if (request.task) setTask(request.sessionID, request.task, undefined, request.targets)
  else if (request.targets) setTargets(request.sessionID, request.targets)
  const grants = makeGrants(missing, extras, request.sessionID, undefined, approvedVia)
  addGrants(grants)
  appendAudit({
    kind: "approval",
    sessionID: request.sessionID,
    detail: { apps: missing, extras, warnings, approvedVia },
  })
  appendAudit({ kind: "grant", sessionID: request.sessionID, detail: { grants } })
  appendAudit({
    kind: "lock",
    sessionID: request.sessionID,
    detail: { acquired: true, pid: record.pid, expiresAt: record.expiresAt },
  })
  return { grants, warnings, lock: record }
}

/** The grants the core may honour: only those of the session holding a live lock. */
export function activeSessionGrants(): { sessionID?: string; acquiredAt?: string; grants: Grant[] } {
  const holder = lock.active()
  if (!holder) return { grants: [] }
  return {
    sessionID: holder.sessionID,
    acquiredAt: holder.acquiredAt,
    grants: grantsForSession(loadGrants(), holder.sessionID),
  }
}

/** Release the screen lock. By default the session's grants are cleared too (Esc, turning the
 *  feature off, session end). A per-task release keeps them: the human approved the app for the whole
 *  session, so the next task can silently re-take the lock without another prompt. */
export function revokeSession(sessionID: string, options: { keepGrants?: boolean } = {}) {
  if (!options.keepGrants) saveGrants(withoutSession(loadGrants(), sessionID))
  lock.release(sessionID)
  appendAudit({
    kind: "release",
    sessionID,
    detail: options.keepGrants ? { reason: "task_release", grantsKept: true } : {},
  })
  return { released: true }
}

export function policyStatus(sessionID?: string) {
  return {
    lock: lock.active() ?? null,
    grants: sessionID ? grantsForSession(loadGrants(), sessionID) : loadGrants(),
    auditCount: readAudit().length,
  }
}

export function auditDecision(
  kind: "deny" | "tool",
  sessionID: string,
  detail: Record<string, unknown>,
): void {
  appendAudit({ kind, sessionID, detail })
}
