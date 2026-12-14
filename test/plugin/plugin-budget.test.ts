import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const data = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-plugin-budget-"))
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = data
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-plugin-budget-lock-"))

test("the user's budget command sets global and task limits without exposing a tool to the agent", async () => {
  const { default: plugin } = await import("../../src/plugin/index.ts")
  const { budgetFor } = await import("../../src/policy/index.ts")
  const registration = { dispose: async () => undefined }
  let command!: { execute: (input: { sessionID: string; prompt: { text: string }; delivery: string }) => Promise<void> }
  const notices: string[] = []
  const ctx = {
    options: { enabled: true },
    command: { transform: async (edit: (editor: { add: (value: typeof command) => void }) => void) => {
      edit({ add: (value) => { command = value } })
      return registration
    } },
    mcp: { transform: async () => registration, reload: async () => {}, list: async () => ({ data: [] }) },
    skill: { transform: async () => registration },
    permission: { hook: async () => registration, assert: async () => {}, list: async () => [] },
    event: { subscribe: async function* () {} },
    tool: { transform: async () => registration, list: async () => [] },
    session: {
      hook: async () => registration,
      get: async () => ({ permissions: [] }),
      update: async () => {},
      interrupt: async () => {},
      prompt: async () => {},
      synthetic: async ({ text }: { text: string }) => { notices.push(text) },
    },
  }
  const dispose = await plugin.setup(ctx as never)
  try {
    const run = (text: string) => command.execute({ sessionID: "ses_budget", prompt: { text }, delivery: "steer" })
    await run("budget 80 10m")
    assert.deepEqual(budgetFor("ses_budget"), { steps: 80, seconds: 600 })
    await run("budget task 100 5m")
    assert.deepEqual(budgetFor("ses_budget"), { steps: 100, seconds: 300 })
    assert.deepEqual(budgetFor("other"), { steps: 80, seconds: 600 })
    await run("budget")
    assert.match(notices.at(-1) ?? "", /Global default: 80 steps \/ 600s/)
    assert.match(notices.at(-1) ?? "", /This task: 100 steps \/ 300s/)
    await run("budget task none")
    assert.equal(budgetFor("ses_budget"), null)
    assert.match(notices.at(-1) ?? "", /Task budget turned off/)
    await run("budget clear")
    assert.deepEqual(budgetFor("ses_budget"), { steps: 80, seconds: 600 })
  } finally {
    await dispose?.()
    fs.rmSync(data, { recursive: true, force: true })
  }
})
