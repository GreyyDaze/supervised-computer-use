/** Memory tools: recall verified past cases, write new ones, and maintain the store. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import type { NativeBridge } from "./bridge.ts"
import {
  compact as compactMemory,
  forget as forgetMemory,
  getObservation,
  loadExperiences,
  memoryStats,
  recall,
  rememberFromEvidence,
  summarize,
} from "../memory/index.ts"

export interface MemoryToolDeps {
  server: McpServer
  bridge: NativeBridge
  text(value: unknown): { content: Array<{ type: "text"; text: string }> }
  failure(error: unknown): { content: Array<{ type: "text"; text: string }>; isError: boolean }
}

export function registerMemoryTools({ server, bridge, text, failure }: MemoryToolDeps): void {
  server.registerTool(
    "computer_recall",
    {
      description:
        "Recall up to 3 verified past cases for this app and intent. Returns a short text block suitable for context.",
      inputSchema: {
        intent: z.string(),
        app: z.string().optional(),
        bundleID: z.string().optional(),
        appVersion: z.string().optional().describe("Override the current app version, e.g. to simulate an update."),
        k: z.number().int().default(3),
      },
    },
    async ({ intent, app, bundleID, appVersion, k }) => {
      try {
        let resolvedVersion: string | undefined
        if (app) {
          const list = await bridge.call<{
            apps: Array<{ name: string; bundleId?: string; version?: string }>
          }>("list_apps")
          resolvedVersion = list.apps.find(
            (entry) =>
              entry.name.toLowerCase() === app.toLowerCase() ||
              (bundleID && entry.bundleId === bundleID),
          )?.version
        }
        const observed = getObservation(app)
        const cases = recall(
          {
            intent,
            app,
            bundleID,
            appVersion: appVersion ?? resolvedVersion,
            fingerprint: {
              ocrText: observed?.fingerprint.ocrText,
              axSignature: observed?.fingerprint.axSignature,
            },
            k,
          },
          loadExperiences(),
        )
        return text({
          text: summarize(cases),
          cases: cases.map(({ record, score, reasons }) => ({
            app: record.app,
            intent: record.intent,
            choice: record.choice,
            score,
            reasons,
            evidenceID: record.evidenceID,
          })),
        })
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_remember",
    {
      description:
        "Write a verified experience to memory. Requires an evidenceID from computer_expect/computer_diff.",
      inputSchema: {
        intent: z.string(),
        evidenceID: z.string(),
        app: z.string().optional(),
      },
    },
    async ({ intent, evidenceID, app }) => {
      try {
        const result = rememberFromEvidence({ intent, evidenceID, app })
        if (!result.ok) return failure(new Error(result.error ?? "Memory write rejected."))
        return text({ written: true, id: result.record?.id, app: result.record?.app })
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_memory_stats",
    { description: "Report memory counts and per-app breakdown.", inputSchema: {} },
    async () => {
      try {
        return text(memoryStats())
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_memory_compact",
    { description: "Prune expired, duplicate, and over-cap memory records.", inputSchema: {} },
    async () => {
      try {
        return text(compactMemory())
      } catch (error) {
        return failure(error)
      }
    },
  )

  server.registerTool(
    "computer_memory_forget",
    {
      description: "Forget memory records for an app or intent. Requires confirm:true.",
      inputSchema: {
        app: z.string().optional(),
        intent: z.string().optional(),
        confirm: z.boolean().default(false),
      },
    },
    async ({ app, intent, confirm }) => {
      if (!confirm) {
        return failure(new Error("Set confirm:true to forget memory records."))
      }
      try {
        return text({ removed: forgetMemory({ app, intent }) })
      } catch (error) {
        return failure(error)
      }
    },
  )
}
