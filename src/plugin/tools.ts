import { NAMESPACE, SERVER_NAME, TOOL_PREFIX, type Options } from "./config.ts"
import {
  auditDecision,
  checkAccess,
  grantAccess,
  policyStatus,
  revokeSession,
} from "../policy/index.ts"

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
    update(input: { sessionID: string; permissions: Rule[] }): Promise<void>
  }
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
  options: { namespace: string; codemode: boolean }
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

/**
 * Thin OpenCode adapter. All decision state lives in policy/; this module
 * only renders OpenCode's approval prompt and flips OpenCode permission rules.
 */
export function createTools(ctx: CtxLike, _options: Options): ToolDef[] {
  const base = { options: { namespace: NAMESPACE, codemode: true } }

  const requestAccess: ToolDef = {
    ...base,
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
          description: "Items the user's request names. No targets means no existing item may be opened or read.",
        },
      },
      required: ["apps"],
      additionalProperties: false,
    },
    async execute(input, context) {
      const apps = strings(input.apps)
      const extras = strings(input.extras)
      const targets = strings(input.targets)
      if (apps.length === 0) {
        return { content: "request_access needs at least one app name in `apps`." }
      }

      const check = checkAccess({ sessionID: context.sessionID, apps, extras })
      if (check.refused.length > 0) {
        auditDecision("deny", context.sessionID, { apps, reason: "password_manager" })
        return {
          content: `Refused: ${check.refused.map((item) => `${item.app} (${item.reason})`).join("; ")}`,
        }
      }
      if (check.lock && check.lock.sessionID !== context.sessionID) {
        auditDecision("deny", context.sessionID, { apps, reason: "lock_held" })
        return { content: `Computer use is held by session ${check.lock.sessionID}.` }
      }
      if (check.missing.length === 0) {
        return { content: `Already approved for this session: ${apps.join(", ")}.` }
      }

      try {
        await ctx.permission.assert({
          sessionID: context.sessionID,
          agent: context.agent,
          source: { type: "tool", messageID: context.messageID, id: context.id },
          action: "computer_use",
          resources: check.missing,
          save: check.missing,
          metadata: { apps: check.missing, extras, warnings: check.warnings },
        })
      } catch (error) {
        auditDecision("deny", context.sessionID, {
          apps: check.missing,
          reason: "user_denied",
          message: error instanceof Error ? error.message : String(error),
        })
        return { content: "Access denied. No computer tool was enabled." }
      }

      let granted: ReturnType<typeof grantAccess>
      try {
        // Another session may have taken the lock while the prompt was open.
        granted = grantAccess({
          sessionID: context.sessionID,
          apps,
          extras,
          targets,
          approvedVia: "opencode_permission_prompt",
        })
      } catch (error) {
        return {
          content: `Access not granted: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
      await ctx.session.update({
        sessionID: context.sessionID,
        permissions: [{ action: TOOL_PREFIX, resource: "*", effect: "allow" }],
      })

      const lines = [
        `Approved for this session: ${granted.grants.map((grant) => `${grant.app} (${grant.level})`).join(", ")}.`,
        ...granted.warnings.map((warning) => `Warning: ${warning}`),
        "Computer tools are enabled for this session only. Use computer_ctl_release when done.",
      ]
      return { content: lines.join("\n") }
    },
  }

  const status: ToolDef = {
    ...base,
    name: "status",
    description: "Report the lock holder and this session's approved apps.",
    input: { type: "object", properties: {}, required: [], additionalProperties: false },
    async execute(_input, context) {
      return {
        content: JSON.stringify(
          {
            server: SERVER_NAME,
            ...policyStatus(context.sessionID),
            unattendedMode: false,
          },
          null,
          2,
        ),
      }
    },
  }

  const release: ToolDef = {
    ...base,
    name: "release",
    description: "Disable computer tools, clear grants, and free the screen lock.",
    input: { type: "object", properties: {}, required: [], additionalProperties: false },
    async execute(_input, context) {
      await ctx.session.update({
        sessionID: context.sessionID,
        permissions: [{ action: TOOL_PREFIX, resource: "*", effect: "deny" }],
      })
      revokeSession(context.sessionID)
      return { content: "Computer use released. Computer tools are denied again." }
    },
  }

  return [requestAccess, status, release]
}
