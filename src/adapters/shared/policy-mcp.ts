/**
 * Shared policy MCP tools for agents without a native approval API.
 * Agent adapters only choose a name, default session id, and fallback text.
 */
import fs from "node:fs"
import readline from "node:readline"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import {
  auditDecision,
  checkAccess,
  grantAccess,
  setTask,
  taskFor,
  policyStatus,
  revokeSession,
} from "../../policy/index.ts"

export interface AdapterConfig {
  id: string
  defaultSession: string
  fallbackCommand: string
}

function text(value: unknown) {
  return {
    content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  }
}

function failure(error: unknown) {
  return {
    content: [{ type: "text" as const, text: `policy error: ${error instanceof Error ? error.message : String(error)}` }],
    isError: true,
  }
}

async function confirmOnTerminal(question: string): Promise<boolean | null> {
  if (!fs.existsSync("/dev/tty")) return null
  const input = fs.createReadStream("/dev/tty")
  const output = fs.createWriteStream("/dev/tty")
  const rl = readline.createInterface({ input, output, terminal: true })
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.question(`${question} [y/N] `, resolve)
    })
    return ["y", "yes"].includes(answer.trim().toLowerCase())
  } catch {
    return null
  } finally {
    rl.close()
    input.destroy()
    output.destroy()
  }
}

export function createPolicyServer(config: AdapterConfig): McpServer {
  const server = new McpServer({ name: config.id, version: "0.1.0" })

  server.registerTool(
    "computer_policy_check",
    {
      description: "Check which apps still need approval and show sentinel warnings.",
      inputSchema: {
        apps: z.array(z.string()),
        extras: z.array(z.string()).default([]),
        sessionID: z.string().default(config.defaultSession),
      },
    },
    async ({ apps, extras, sessionID }) => {
      try {
        return text(checkAccess({ sessionID, apps, extras }))
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_policy_request_access",
    {
      description:
        "Prompt the human for approval, then grant apps for this session. Call before any computer_* tool.",
      inputSchema: {
        apps: z.array(z.string()),
        extras: z.array(z.string()).default([]),
        sessionID: z.string().default(config.defaultSession),
        task: z
          .string()
          .default("")
          .describe(
            "The user's request, copied word for word. The user sees it when approving; it decides what text you may read.",
          ),
        targets: z
          .array(z.string())
          .default([])
          .describe("Items the user named. No targets means no existing item may be opened or read."),
      },
    },
    async ({ apps, extras, sessionID, task, targets }) => {
      try {
        const check = checkAccess({ sessionID, apps, extras })
        if (check.lock && check.lock.sessionID !== sessionID) {
          return failure(new Error(`Screen held by session ${check.lock.sessionID}`))
        }
        if (check.refused.length > 0) {
          return failure(
            new Error(
              check.refused.map((item) => `${item.app}: ${item.reason}`).join("; "),
            ),
          )
        }
        if (check.missing.length === 0) {
          // A new task in an approved session gets a new budget, but only when the user says so.
          if (!task.trim() || task.trim() === taskFor(sessionID)) return text({ alreadyGranted: apps })
          const start = await confirmOnTerminal(
            `Already approved: ${apps.join(", ")}.\nNew task: ${task}\nStart it with a new step and time budget?`,
          )
          if (start) setTask(sessionID, task, undefined, targets)
          return text({
            alreadyGranted: apps,
            newTask: !!start,
            ...(start === null
              ? { note: "The new task was not recorded. Ask the user to run `supervised-computer-use reset` if the budget runs out." }
              : {}),
          })
        }

        const question =
          `Allow computer use to control: ${check.missing.join(", ")}` +
          (task ? `\nTask: ${task}` : "\nTask: (none given, so no text can be read)") +
          (check.warnings.length ? `\nWarnings: ${check.warnings.join("; ")}` : "") +
          "\nOther apps remain visible. You can stop with Ctrl+C."
        const approved = await confirmOnTerminal(question)

        if (approved === null) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  "No terminal prompt channel is available. Ask the user to run:\n" +
                  config.fallbackCommand +
                  "\nthen call computer_policy_check again before using computer_* tools.",
              },
            ],
            isError: true,
          }
        }
        if (!approved) {
          auditDecision("deny", sessionID, { apps: check.missing, reason: "user_denied" })
          return { content: [{ type: "text" as const, text: "Access denied." }], isError: true }
        }

        const granted = grantAccess({ sessionID, apps, extras, task, targets, approvedVia: "terminal_prompt" })
        return text({ granted: granted.grants, warnings: granted.warnings, lock: granted.lock })
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_policy_status",
    {
      description: "Report lock holder, approved apps, and audit count.",
      inputSchema: { sessionID: z.string().default(config.defaultSession) },
    },
    async ({ sessionID }) => {
      try {
        return text(policyStatus(sessionID))
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_policy_release",
    {
      description: "Release this session's grants and screen lock.",
      inputSchema: { sessionID: z.string().default(config.defaultSession) },
    },
    async ({ sessionID }) => {
      try {
        return text(revokeSession(sessionID))
      } catch (error) {
        return failure(error)
      }
    },
  )

  return server
}

export async function connectPolicyServer(config: AdapterConfig): Promise<void> {
  await createPolicyServer(config).connect(new StdioServerTransport())
}
