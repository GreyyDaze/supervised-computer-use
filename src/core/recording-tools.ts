/** Screen recording and action replay. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import type { NativeBridge } from "./bridge.ts"
import { hasRedacted, readCoreAudit, WINDOW_INPUT_METHODS } from "./security.ts"
import { shieldResult, type Scope } from "./shield.ts"
import { sleep } from "./limits.ts"
import type { ErrorResult, TextResult } from "./context.ts"

export interface RecordingToolDeps {
  server: McpServer
  bridge: NativeBridge
  guardedCall<T>(method: string, params?: Record<string, unknown>): Promise<T>
  text(value: unknown): TextResult
  failure(error: unknown): ErrorResult
  currentScope(): Scope
}

export function registerRecordingTools({ server, bridge, guardedCall, text, failure, currentScope }: RecordingToolDeps): void {
  server.registerTool(
    "computer_record_start",
    {
      description: "Start frame-based recording of the main display into a directory.",
      inputSchema: {
        directory: z.string().default("/tmp/computer-use-frames"),
        fps: z.number().int().default(10),
      },
    },
    async ({ directory, fps }) => {
      try {
        return text(await guardedCall("record_start", { directory, fps }))
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_record_stop",
    { description: "Stop the active screen recording.", inputSchema: {} },
    async () => {
      try {
        return text(await guardedCall("record_stop"))
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_record_status",
    { description: "Report whether a screen recording is active.", inputSchema: {} },
    async () => {
      try {
        return text(await bridge.call("record_status"))
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_record_render",
    {
      description:
        "Render recorded PNG frames into an mp4 with ffmpeg. Use after record_stop.",
      inputSchema: { output: z.string().default("/tmp/computer-use-session.mp4") },
    },
    async ({ output }) => {
      try {
        return text(await guardedCall("record_render", { output }))
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_replay",
    {
      description:
        "Replay recorded actions from core-audit.jsonl. Dry-run by default; set confirm:true to execute. Replay stops at typed text or window management commands that need a fresh window ID. Every executed step passes the live approval gate.",
      inputSchema: {
        limit: z.number().int().default(50),
        delayMs: z.number().int().default(100),
        dryRun: z.boolean().default(true),
        confirm: z.boolean().default(false),
      },
    },
    async ({ limit, delayMs, dryRun, confirm }) => {
      try {
        const steps = readCoreAudit()
          .filter((entry) => typeof entry.method === "string")
          .slice(-Math.max(1, limit))
          .map((entry) => ({
            method: entry.method as string,
            params: (entry.params ?? {}) as Record<string, unknown>,
            ts: entry.ts,
          }))
        if (dryRun || !confirm) {
          return text({ dryRun: true, plannedSteps: steps.length, steps })
        }
        const results: Array<Record<string, unknown>> = []
        for (const step of steps) {
          const blocked = WINDOW_INPUT_METHODS.has(step.method)
            ? "Window IDs are temporary. Use computer_list_windows and call the window tool with a current ID."
            : hasRedacted(step.params) ? "Typed text is not stored in the audit log, so this step cannot be replayed." : undefined
          if (blocked) {
            results.push({ ...step, ok: false, error: blocked })
            break
          }
          try {
            const result = await guardedCall<Record<string, unknown>>(step.method, step.params)
            results.push({ ...step, ok: true, result: shieldResult(step.method, result, currentScope()) })
          } catch (error) {
            results.push({
              ...step,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
            break
          }
          await sleep(delayMs)
        }
        return text({ dryRun: false, executed: results.length, results })
      } catch (error) {
        return failure(error)
      }
    },
  )
}
