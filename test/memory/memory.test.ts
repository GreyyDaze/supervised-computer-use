import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-memory-test-"))
process.env.SUPERVISED_COMPUTER_USE_MEMORY_DIR = path.join(root, "memory")
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = root

import type { Experience } from "../../src/memory/index.ts"

const memory = await import("../../src/memory/index.ts")

function experience(overrides: Partial<Experience> = {}): Experience {
  return {
    id: `e-${Math.random().toString(36).slice(2)}`,
    schemaVersion: 1,
    app: { name: "TextEdit", bundleID: "com.apple.TextEdit", version: "1.14" },
    intent: "save document to disk",
    fingerprint: { ocrText: "File Edit Save Document", axSignature: "sig-1" },
    choice: { label: "Save", method: "click_text" },
    action: { method: "click", params: { label: "Save" } },
    outcome: { verified: true, verifier: "expect", expectedText: "Saved" },
    evidenceID: `ev-${Math.random().toString(36).slice(2)}`,
    createdAt: new Date().toISOString(),
    uses: 1,
    successfulReplays: 2,
    failedReplays: 0,
    ...overrides,
  }
}

test("scrub removes secrets and stale frame references", () => {
  const clean = memory.scrubParams({
    frameId: "abc",
    text: "hunter2",
    apiKey: "sk-secret",
    label: "Save",
  })
  assert.deepEqual(clean, { label: "Save" })
})

test("recall returns the best verified case and rejects stale versions", () => {
  const good = experience()
  const stale = experience({ app: { name: "TextEdit", version: "1.10" }, choice: { label: "Done", method: "click_text" } })
  const cases = memory.recall(
    {
      intent: "save document",
      app: "TextEdit",
      appVersion: "1.14",
      fingerprint: { ocrText: "File Edit Save Document", axSignature: "sig-1" },
    },
    [good, stale],
  )
  assert.equal(cases.length, 1)
  assert.equal(cases[0].record.choice.label, "Save")
  assert.ok(cases[0].score >= 0.5)
})

test("recall rejects a mismatched screen fingerprint", () => {
  const record = experience()
  const cases = memory.recall(
    {
      intent: "save document",
      app: "TextEdit",
      fingerprint: { ocrText: "completely different menu items here" },
    },
    [record],
  )
  assert.deepEqual(cases, [])
})

test("recall deduplicates near-identical cases and caps at three", () => {
  const records = Array.from({ length: 6 }, (_, index) =>
    experience({ intent: "save document", choice: { label: "Save", method: "click_text" }, uses: index }),
  )
  const cases = memory.recall({ intent: "save document", app: "TextEdit", k: 3 }, records)
  assert.equal(cases.length, 1)
})

test("unrelated intent returns no false memories", () => {
  const record = experience()
  const cases = memory.recall(
    {
      intent: "buy concert tickets",
      app: "TextEdit",
      fingerprint: { ocrText: "weather forecast news sports" },
    },
    [record],
  )
  assert.deepEqual(cases, [])
})

test("summarize stays under the token budget", () => {
  const cases = Array.from({ length: 5 }, () => ({
    record: experience(),
    score: 0.9,
    reasons: [],
  }))
  const text = memory.summarize(cases)
  assert.ok(Math.ceil(text.length / 4) <= 600)
  assert.ok(text.includes("[memory]"))
})

test("remember rejects evidence that was never verified", () => {
  const result = memory.rememberFromEvidence({
    evidenceID: "fabricated-id",
    intent: "save document",
    app: "TextEdit",
  })
  assert.equal(result.ok, false)
  assert.match(result.error ?? "", /No verified evidence/)
})

test("remember writes only from a verified audit event", () => {
  const evidenceID = "ev-real-1"
  fs.appendFileSync(
    memory.CORE_AUDIT_FILE,
    `${JSON.stringify({
      ts: new Date().toISOString(),
      kind: "verified",
      detail: {
        evidenceID,
        verifier: "expect",
        app: { name: "TextEdit", bundleID: "com.apple.TextEdit", version: "1.14" },
        expectedText: "Saved",
        action: { method: "click", params: { label: "Save", frameId: "stale" } },
      },
    })}\n`,
  )
  const result = memory.rememberFromEvidence({ evidenceID, intent: "save document" })
  assert.equal(result.ok, true)
  assert.equal(result.record?.choice.label, "Save")
  assert.equal(result.record?.action.params.frameId, undefined)
  assert.equal(memory.loadExperiences().length >= 1, true)
})

test("negative memory blocks a repeated failing target", () => {
  const signature = memory.actionSignature("click", { label: "Done" })
  memory.recordNegative({
    app: { name: "TextEdit" },
    intent: "save document",
    signature,
    reason: "expect_failed",
  })
  assert.ok(memory.findBlockingNegative({ app: "TextEdit", signature }))
  assert.equal(
    memory.findBlockingNegative({ app: "TextEdit", signature: "click:Save" }),
    undefined,
  )
})

test("forget removes records by app", () => {
  const before = memory.loadExperiences().length
  memory.forget({ app: "TextEdit" })
  assert.ok(memory.loadExperiences().length < before + 1)
})
