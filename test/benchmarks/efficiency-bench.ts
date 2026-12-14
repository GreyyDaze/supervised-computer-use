// Complex-task efficiency benchmark: `node test/efficiency-bench.ts`
//
// Complex task adapted from OSWorld 2.0 Task 008, "Complete an expense
// reimbursement", created by Tianbao Xie and collaborators (xlang-ai):
// https://arxiv.org/abs/2606.29537
// Detailed task analysis:
// https://ajing.github.io/posts/2026-10-03-osworld-task-design-long-horizon-workflows
//
// The original task requires the agent to consult guidelines, reconcile
// receipts with bank records, recover employee details from an old report,
// handle a mid-task policy change, and actually submit. Published failures
// gather evidence for hundreds of steps and never deliver.
//
// This benchmark models 12 decision steps of that workflow. Two arms: memory
// OFF and memory ON (12 verified decisions written through computer_remember).
// Steps 8-9 simulate the mid-task policy change by querying with a different
// app version; the staleness gate must reject those old memories.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-osworld-task008-"))
const memoryDir = path.join(scratch, "memory")
const auditFile = path.join(scratch, "core-audit.jsonl")
fs.mkdirSync(memoryDir, { recursive: true })

interface Step {
  app: string
  bundleID: string
  intent: string
  label: string
  changedVersion?: string
}

// Ordered dependencies from the OSWorld reimbursement scenario.
const steps: Step[] = [
  { app: "TextEdit", bundleID: "com.apple.TextEdit", intent: "read reimbursement guidelines and required categories", label: "Guidelines" },
  { app: "Finder", bundleID: "com.apple.finder", intent: "find the flight receipt in downloads", label: "Flight Receipt" },
  { app: "Finder", bundleID: "com.apple.finder", intent: "find the lodging receipt in downloads", label: "Lodging Receipt" },
  { app: "Finder", bundleID: "com.apple.finder", intent: "find the conference registration receipt", label: "Registration Receipt" },
  { app: "Safari", bundleID: "com.apple.Safari", intent: "check bank records for the flight charge", label: "Bank Records" },
  { app: "Safari", bundleID: "com.apple.Safari", intent: "reconcile lodging receipt with the bank statement", label: "Reconcile" },
  { app: "TextEdit", bundleID: "com.apple.TextEdit", intent: "recover employee details from the old expense report", label: "Employee Details" },
  { app: "TextEdit", bundleID: "com.apple.TextEdit", intent: "policy update adds a new receipt requirement", label: "Policy Update", changedVersion: "2.0" },
  { app: "TextEdit", bundleID: "com.apple.TextEdit", intent: "recheck the amount invalidated by the new message", label: "Recheck Amount", changedVersion: "2.0" },
  { app: "Finder", bundleID: "com.apple.finder", intent: "prepare the receipt attachments", label: "Attachments" },
  { app: "TextEdit", bundleID: "com.apple.TextEdit", intent: "fill the reimbursement request form", label: "Reimbursement Form" },
  { app: "TextEdit", bundleID: "com.apple.TextEdit", intent: "submit the reimbursement request", label: "Submit Request" },
]

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["src/core/index.ts"],
  cwd: root,
  stderr: "inherit",
  env: {
    COMPUTER_USE_TOOLS: "full",
    ...process.env,
    SUPERVISED_COMPUTER_USE_DATA_DIR: scratch,
    SUPERVISED_COMPUTER_USE_MEMORY_DIR: memoryDir,
    SUPERVISED_COMPUTER_USE_LOCK_DIR: path.join(scratch, "lock"),
  },
})
const client = new Client({ name: "osworld-task008-benchmark", version: "1.0.0" })
await client.connect(transport)

const totals = { calls: 0, textBytes: 0, started: Date.now() }
type ToolResult = Awaited<ReturnType<typeof client.callTool>>

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const result = await client.callTool({ name, arguments: args })
  totals.calls += 1
  for (const part of result.content as Array<{ type: string; text?: string }>) {
    if (part.type === "text") totals.textBytes += (part.text ?? "").length
  }
  return result
}

function data(result: ToolResult): Record<string, any> {
  const part = (result.content as Array<{ type: string; text?: string }>).find(
    (entry) => entry.type === "text",
  )
  try {
    return JSON.parse(part?.text ?? "{}")
  } catch {
    return { raw: part?.text ?? "" }
  }
}

async function runArm() {
  const before = { calls: totals.calls, bytes: totals.textBytes, started: Date.now() }
  let correct = 0
  let rejectedByStaleness = 0
  let contextChars = 0

  for (const step of steps) {
    const args: Record<string, unknown> = {
      intent: step.intent,
      app: step.app,
      k: 3,
    }
    if (step.changedVersion) args.appVersion = step.changedVersion
    const result = await call("computer_recall", args)
    const parsed = data(result)
    contextChars += (parsed.text ?? "").length
    const cases = parsed.cases ?? []

    if (step.changedVersion) {
      if (cases.length === 0) rejectedByStaleness += 1
    } else if (cases[0]?.choice?.label === step.label) {
      correct += 1
    }
  }

  return {
    decisionSteps: steps.length,
    stableSteps: steps.filter((step) => !step.changedVersion).length,
    correctLabels: correct,
    staleCasesRejected: rejectedByStaleness,
    calls: totals.calls - before.calls,
    textBytes: totals.textBytes - before.bytes,
    ms: Date.now() - before.started,
    avgContextTokens: Number((contextChars / steps.length / 4).toFixed(1)),
  }
}

try {
  await runArm() // warm-up
  const cold = await runArm()

  const running = data(await call("computer_list_apps")).apps as Array<{
    name: string
    bundleId?: string
    version?: string
  }>
  const versionFor = (app: string, bundleID: string) =>
    running.find((entry) => entry.name === app || entry.bundleId === bundleID)?.version || "1.0"

  const evidenceIDs = steps.map((_, index) => `task008-evidence-${index}`)
  steps.forEach((step, index) => {
    fs.appendFileSync(
      auditFile,
      `${JSON.stringify({
        ts: new Date().toISOString(),
        kind: "verified",
        detail: {
          evidenceID: evidenceIDs[index],
          verifier: "expect",
          app: { name: step.app, bundleID: step.bundleID, version: versionFor(step.app, step.bundleID) },
          expectedText: step.label,
          action: { method: "click", params: { label: step.label } },
          choice: { label: step.label, method: "click_text" },
        },
      })}\n`,
    )
  })

  let written = 0
  for (const [index, step] of steps.entries()) {
    const result = await call("computer_remember", {
      intent: step.intent,
      evidenceID: evidenceIDs[index],
      app: step.app,
    })
    if (!(result as { isError?: boolean }).isError) written += 1
  }
  if (written !== steps.length) throw new Error(`Only ${written}/${steps.length} memories written`)

  const stats = data(await call("computer_memory_stats"))
  await runArm() // warm-up
  const warm = await runArm()

  console.log(
    JSON.stringify(
      {
        task:
          "OSWorld 2.0 Task 008 (expense reimbursement), adapted to 12 dependent decisions",
        source: "https://arxiv.org/abs/2606.29537 — Tianbao Xie et al. (xlang-ai)",
        cold,
        warm,
        verifiedMemoriesWritten: written,
        memoryStats: { experiences: stats.experiences, negatives: stats.negatives },
      },
      null,
      2,
    ),
  )
} catch (error) {
  console.error("BENCHMARK FAILED:", error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  await client.close()
}
