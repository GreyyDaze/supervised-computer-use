// Manual benchmark: `node test/memory-bench.ts`
// Measures retrieval quality and context cost on a fixed fixture suite.
// Two arms: exact OCR fingerprint and noisy OCR (one token dropped + noise).
// This is NOT a model-driven A/B task run.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Experience } from "../../src/memory/index.ts"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-memory-bench-"))
process.env.SUPERVISED_COMPUTER_USE_MEMORY_DIR = path.join(dir, "memory")
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = dir
const memory = await import("../../src/memory/index.ts")

const fixtures: Array<{ intent: string; label: string; query: string; ocr: string }> = [
  { intent: "save document to disk", label: "Save", query: "save my file", ocr: "File Edit Save Document" },
  { intent: "close dialog without saving", label: "Cancel", query: "discard changes and close", ocr: "Save Cancel Close dialog" },
  { intent: "change font size to large", label: "Font", query: "make the text bigger", ocr: "Format Font Size Text" },
  { intent: "find a word in the document", label: "Search", query: "locate a word", ocr: "Edit Find Search Document" },
  { intent: "export document to pdf", label: "Export", query: "make a pdf", ocr: "File Export PDF Document" },
  { intent: "open a new browser tab", label: "New Tab", query: "open another tab", ocr: "File New Tab Browser" },
  { intent: "reload the current page", label: "Reload", query: "refresh the website", ocr: "View Reload Page Browser" },
  { intent: "clear browsing history", label: "Clear History", query: "delete visited pages", ocr: "History Clear Browsing Data" },
  { intent: "search the web", label: "Search", query: "look something up online", ocr: "Address Search Web Browser" },
  { intent: "bookmark this page", label: "Bookmark", query: "save this website", ocr: "Bookmark Add Page Browser" },
]

const records: Experience[] = fixtures.map((fixture, index) => ({
  id: `bench-${index}`,
  schemaVersion: 1,
  app: {
    name: index < 5 ? "TextEdit" : "Safari",
    bundleID: index < 5 ? "com.apple.TextEdit" : "com.apple.Safari",
    version: "1.0",
  },
  intent: fixture.intent,
  fingerprint: { ocrText: fixture.ocr, axSignature: `bench-${index}` },
  choice: { label: fixture.label, method: "click_text" },
  action: { method: "click", params: { label: fixture.label } },
  outcome: { verified: true, verifier: "expect", expectedText: fixture.label },
  evidenceID: `ev-bench-${index}`,
  createdAt: new Date().toISOString(),
  uses: 1,
  successfulReplays: 2,
  failedReplays: 0,
}))

function noisy(ocr: string): string {
  const words = ocr.split(" ").filter(Boolean)
  words.splice(Math.floor(words.length / 2), 1)
  return `${words.join(" ")} notification update`
}

function measure(useNoise: boolean) {
  let hit1 = 0
  let hit3 = 0
  let contextTokens = 0
  const details: Array<Record<string, unknown>> = []

  for (const [index, fixture] of fixtures.entries()) {
    const cases = memory.recall(
      {
        intent: fixture.query,
        app: index < 5 ? "TextEdit" : "Safari",
        appVersion: "1.0",
        fingerprint: { ocrText: useNoise ? noisy(fixture.ocr) : fixture.ocr },
        k: 3,
      },
      records,
    )
    const labels = cases.map((entry) => entry.record.choice.label)
    if (labels[0] === fixture.label) hit1 += 1
    if (labels.includes(fixture.label)) hit3 += 1
    contextTokens += Math.ceil(memory.summarize(cases).length / 4)
    details.push({ query: fixture.query, expected: fixture.label, got: labels })
  }
  return {
    cases: fixtures.length,
    hitAt1: hit1,
    hitAt3: hit3,
    hitRateAt1: Number((hit1 / fixtures.length).toFixed(3)),
    hitRateAt3: Number((hit3 / fixtures.length).toFixed(3)),
    avgContextTokens: Number((contextTokens / fixtures.length).toFixed(1)),
    ...(process.env.DEBUG ? { details } : {}),
  }
}

let negativeCorrect = 0
for (const [index, fixture] of fixtures.entries()) {
  const app = index < 5 ? "TextEdit" : "Safari"
  memory.recordNegative({
    app: { name: app },
    intent: fixture.query,
    signature: memory.actionSignature("click", { label: `${fixture.label}-WRONG` }),
    reason: "expect_failed",
  })
  if (!memory.findBlockingNegative({ app, signature: memory.actionSignature("click", { label: fixture.label }) })) {
    negativeCorrect += 1
  }
}

const unrelatedCases = memory.recall(
  {
    intent: "buy concert tickets",
    app: "TextEdit",
    fingerprint: { ocrText: "weather forecast news sports" },
    k: 3,
  },
  records,
).length

console.log(
  JSON.stringify(
    {
      unrelatedIntentFalsePositives: unrelatedCases,
      exactOCR: measure(false),
      noisyOCR: measure(true),
      negativeBlockPrecision: Number((negativeCorrect / fixtures.length).toFixed(3)),
      maxContextTokens: 600,
      recallToolCount: 5,
    },
    null,
    2,
  ),
)
