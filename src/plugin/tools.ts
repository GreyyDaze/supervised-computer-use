import { APP_ACCESS_ACTION, gateRules, NAMESPACE, SERVER_NAME, TOOL_PREFIX } from "./config.ts"
import { itemStem, matchesItemName, taskScope, type Scope } from "../core/shield.ts"
import {
  auditDecision,
  checkAccess,
  grantAccess,
  markTaskReleased,
  policyStatus,
  revokeSession,
  setTargets,
  taskStateFor,
} from "../policy/index.ts"
import { active as activeLock } from "../policy/lock.ts"

/** Words that say what kind of thing it is, not which one. They never make a name valid. */
const GENERIC = new Set(["file", "files", "text", "note", "notes", "document", "folder", "list", "item", "items", "desktop", "email", "message", "reminder", "reminders", "the", "and"])

/** An extension from the user's request or clarification is binding. */
export function namedInRequest(name: string, request: string, scope: Scope = taskScope(request)): boolean {
  const stem = itemStem(name)
  const related = scope.targets.filter((target) => itemStem(target) === stem)
  if (related.length) return related.some((target) => matchesItemName(name, target) || matchesItemName(target, name))
  if (!stem.split(/[^\p{L}\p{N}]+/u).some((word) => word.length >= 3 && !GENERIC.has(word))) return false
  // An unquoted multi-word title can be supplied verbatim, never assembled from scattered words.
  const literal = name.normalize("NFC").trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?<![\\p{L}\\p{N}_.-])${literal}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, "iu").test(request.normalize("NFC"))
}

export interface Rule {
  action: string
  resource: string
  effect: "allow" | "ask" | "deny"
}

export interface CtxLike {
  permission: {
    assert(input: {
      sessionID: string
      agent?: string
      source: { type: "tool"; messageID: string; id: string }
      action: string
      resources: string[]
      save?: string[]
      metadata?: Record<string, unknown>
    }): Promise<void>
  }
  session: {
    get(input: { sessionID: string }): Promise<{ permissions?: readonly Rule[] }>
    update(input: { sessionID: string; permissions: Rule[] }): Promise<void>
  }
}

const permissionUpdates = new Map<string, Promise<void>>()

export async function setComputerToolPermission(ctx: CtxLike, sessionID: string, allowed: boolean): Promise<void> {
  // An approval and a release can overlap while OpenCode reads or writes the rules.
  const previous = permissionUpdates.get(sessionID) ?? Promise.resolve()
  const pending = previous.catch(() => undefined).then(async () => {
    const session = await ctx.session.get({ sessionID })
    const canControl = allowed && activeLock()?.sessionID === sessionID && !taskStateFor(sessionID)?.released
    const permissions = (session.permissions ?? []).filter(
      (rule) => rule.action !== TOOL_PREFIX || rule.resource !== "*",
    )
    await ctx.session.update({ sessionID, permissions: [...permissions, ...gateRules(canControl)] })
  })
  permissionUpdates.set(sessionID, pending)
  try {
    await pending
  } finally {
    if (permissionUpdates.get(sessionID) === pending) permissionUpdates.delete(sessionID)
  }
}

export async function releaseComputerUse(ctx: CtxLike, sessionID: string): Promise<void> {
  markTaskReleased(sessionID)
  revokeSession(sessionID, { keepGrants: true })
  await setComputerToolPermission(ctx, sessionID, false)
}

export interface ToolContext {
  sessionID: string
  agent?: string
  messageID: string
  id: string
  signal?: AbortSignal
  progress?: (input: { status: string }) => Promise<void>
}

export interface ToolDef {
  name: string
  description: string
  input: {
    type: "object"
    properties: Record<string, unknown>
    required: string[]
    additionalProperties: false
  }
  options: { namespace: string; codemode: boolean | { pinned: boolean } }
  execute: (
    input: Record<string, unknown>,
    context: ToolContext,
  ) => Promise<{ content: string }>
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : []
}

export function accessStatus(sessionID: string) {
  const status = policyStatus(sessionID)
  const task = taskStateFor(sessionID)
  return {
    ...status,
    allowedItems: taskScope(task?.task, task?.targets, task?.clarifiedTargets).targets,
    screenControl: !status.lock ? "free" : status.lock.sessionID === sessionID ? "held_by_this_session" : "held_by_another_session",
    unattendedMode: false,
  } as const
}

export function accessSummary(status: ReturnType<typeof accessStatus>): string {
  const apps = status.grants.map(({ app, level }) => `${app} (${level})`).join(", ")
  return [
    `Approved apps: ${apps || "none"}.`,
    `Allowed items for this task: ${status.allowedItems.join(", ") || "none"}.`,
    `Screen control: ${status.screenControl.replaceAll("_", " ")}.`,
  ].join("\n")
}

/**
 * Thin OpenCode adapter. All decision state lives in policy/; this module
 * only renders OpenCode's approval prompt and flips OpenCode permission rules.
 */
export function createTools(ctx: CtxLike, isEnabled: () => boolean): ToolDef[] {
  const base = { options: { namespace: NAMESPACE, codemode: true } }

  const requestAccess: ToolDef = {
    options: { namespace: NAMESPACE, codemode: { pinned: true } },
    name: "request_access",
    description:
      "Request permission to control named macOS apps in this session. Must be called before any computer tool.",
    input: {
      type: "object",
      properties: {
        apps: { type: "array", items: { type: "string" } },
        extras: { type: "array", items: { type: "string" } },
        targets: {
          type: "array",
          items: { type: "string" },
          description: "Optional item names as written by the user. The task also recognizes names from the user's request and clarifications.",
        },
      },
      required: ["apps"],
      additionalProperties: false,
    },
    async execute(input, context) {
      const { sessionID } = context
      const task = taskStateFor(sessionID)
      const activeTask = () => {
        const current = taskStateFor(sessionID)
        return isEnabled() && !current?.released && current?.at === task?.at && current?.turn === task?.turn
      }
      if (!isEnabled()) return { content: "Computer use is off. The user can turn it on with /computer-use on." }
      const ended = { content: "Screen control was released or the task changed. Wait for a new user message before requesting access again." }
      if (!activeTask()) return ended
      context.signal?.throwIfAborted()

      // A file or note name is not an app: the agent put "TODO" in `apps`, which granted an app
      // called TODO and never reached the item. Names the request points at move to the item list.
      const scope = taskScope(task?.task, task?.targets, task?.clarifiedTargets)
      const itemNames = new Set(scope.targets.map(itemStem))
      const movedToItems: string[] = []
      const apps = strings(input.apps).filter((app) => {
        if (!itemNames.has(itemStem(app))) return true
        movedToItems.push(app)
        return false
      })
      const extras = strings(input.extras)
      const asked = [...strings(input.targets), ...movedToItems]
      const accepted = asked.filter((name) => namedInRequest(name, task?.task ?? "", scope))
      const additional = accepted.filter((name) => !itemNames.has(itemStem(name)))
      const targets = [...(task?.targets ?? []), ...additional]
      const rejected = asked.filter((name) => !accepted.includes(name))
      const rejectedNote = rejected.length ? `Item names outside the user's request: ${rejected.join(", ")}.` : ""
      if (apps.length === 0) {
        return { content: "App approval needs at least one macOS app name in `apps` (for example Finder). Put filenames and item titles in `targets`." }
      }

      const check = checkAccess({ sessionID, apps, extras })
      if (check.refused.length > 0) {
        auditDecision("deny", sessionID, { apps, reason: "password_manager" })
        return {
          content: `Refused: ${check.refused.map((item) => `${item.app} (${item.reason})`).join("; ")}`,
        }
      }
      if (check.lock && check.lock.sessionID !== sessionID) {
        auditDecision("deny", sessionID, { apps, reason: "lock_held" })
        return { content: `Computer use is held by session ${check.lock.sessionID}.` }
      }
      if (check.missing.length) {
        try {
          await ctx.permission.assert({
            sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
            action: APP_ACCESS_ACTION,
            resources: check.missing,
            // No durable "always allow": session approval is ours, not an OpenCode project rule.
            save: [],
            metadata: { apps: check.missing, extras, warnings: check.warnings },
          })
        } catch (error) {
          auditDecision("deny", sessionID, { apps: check.missing, reason: "user_denied" })
          throw error
        }
      }
      context.signal?.throwIfAborted()
      if (!activeTask()) return ended

      try {
        if (check.missing.length || activeLock()?.sessionID !== sessionID) {
          // A new task can reuse its session's grants; the lock is still exclusive.
          grantAccess({
            sessionID, apps: check.missing, extras, targets,
            approvedVia: check.missing.length ? "opencode_permission_prompt" : "session_reused",
          })
        } else if (additional.length) {
          setTargets(sessionID, targets)
        }
      } catch (error) {
        return {
          content: `Access not granted: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
      await setComputerToolPermission(ctx, sessionID, true)
      const status = accessStatus(sessionID)
      if (!activeTask() || status.screenControl !== "held_by_this_session") return ended
      return { content: [accessSummary(status), rejectedNote, ...check.warnings.map((warning) => `Warning: ${warning}`)].filter(Boolean).join("\n") }
    },
  }

  const status: ToolDef = {
    ...base,
    name: "status",
    description: "Report approved apps, allowed items for this task, and who holds screen control.",
    input: { type: "object", properties: {}, required: [], additionalProperties: false },
    async execute(_input, context) {
      return {
        content: JSON.stringify({ server: SERVER_NAME, ...accessStatus(context.sessionID) }, null, 2),
      }
    },
  }

  const release: ToolDef = {
    ...base,
    name: "release",
    description: "Disable computer tools and free the screen lock while keeping this session's app approvals.",
    input: { type: "object", properties: {}, required: [], additionalProperties: false },
    async execute(_input, context) {
      await releaseComputerUse(ctx, context.sessionID)
      return {
        content:
          "Computer use released for this task. Computer tools are denied again; the next task can re-enable them without a new approval.",
      }
    },
  }

  return [requestAccess, status, release]
}
