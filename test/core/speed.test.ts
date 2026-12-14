// Fixes for slow runs: a wait is one step, a bundle id matches an app approved by name,
// and a click aimed at the app already in front is sent as a normal click.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-speed-data-"))
const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-speed-lock-"))
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = dataDir
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = lockDir
const policy = await import("../../src/policy/index.ts")
const helperLog = path.join(dataDir, "helper.log")

type Result = Awaited<ReturnType<Client["callTool"]>>
const body = (result: Result) => (result.content as Array<{ text?: string }>)[0]?.text ?? ""

async function withServer(apps: string[], env: Record<string, string>, run: (client: Client) => Promise<void>) {
  fs.writeFileSync(helperLog, "")
  const client = new Client({ name: "speed-test", version: "1.0.0" })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["src/core/index.ts"],
      cwd: root,
      stderr: "inherit",
      env: {
        ...getDefaultEnvironment(),
        SUPERVISED_COMPUTER_USE_DATA_DIR: dataDir,
        SUPERVISED_COMPUTER_USE_LOCK_DIR: lockDir,
        SUPERVISED_COMPUTER_USE_NATIVE: path.join(root, "test", "fixtures", "fake-helper.mjs"),
        COMPUTER_USE_TOOLS: "full",
        FAKE_HELPER_LOG: helperLog,
        COMPUTER_USE_HIDE_OTHERS: "0",
        ...env,
      },
    }),
  )
  policy.grantAccess({ sessionID: "speed", apps, approvedVia: "test_prompt" })
  try {
    await run(client)
  } finally {
    await client.close()
    policy.revokeSession("speed")
  }
}

test("a wait that polls many times uses one step of the budget", async () => {
  await withServer(["TextEdit"], { COMPUTER_USE_MAX_STEPS: "3" }, async (client) => {
    const wait = await client.callTool({
      name: "computer_wait_for_window",
      arguments: { titleContains: "never there", timeoutMs: 1500, intervalMs: 10 },
    })
    assert.notEqual(wait.isError, true, body(wait))
    assert.match(body(wait), /"found": false/)
    const polls = fs.readFileSync(helperLog, "utf8").split("\n").filter((line) => line.includes('"list_windows"'))
    assert.ok(polls.length > 3, `expected many polls, saw ${polls.length}`)
    // Budget of 3: the wait used one, so two more calls still run.
    for (let index = 0; index < 2; index++) {
      const look = await client.callTool({ name: "computer_observe", arguments: { pid: 101 } })
      assert.notEqual(look.isError, true, body(look))
    }
    const over = await client.callTool({ name: "computer_observe", arguments: { pid: 101 } })
    assert.match(body(over), /budget exhausted/)
  })
})

test("launching by bundle id works for an app approved by its name", { skip: process.platform !== "darwin" }, async () => {
  await withServer(["System Settings"], { SUPERVISED_COMPUTER_USE_CONFIRM: "/usr/bin/false" }, async (client) => {
    const byId = await client.callTool({ name: "computer_launch_app", arguments: { identifier: "com.apple.systempreferences" } })
    assert.notEqual(byId.isError, true, body(byId))
    const other = await client.callTool({ name: "computer_launch_app", arguments: { identifier: "com.apple.Notes" } })
    assert.equal(other.isError, true, "an app that was not approved is still refused")
    assert.match(body(other), /not approved/)
  })
})

test("an unapproved app is granted after the user approves at launch", { skip: process.platform !== "darwin" }, async () => {
  const confirm = path.join(root, "test", "fixtures", "confirm-allow.sh")
  await withServer(["System Settings"], { SUPERVISED_COMPUTER_USE_CONFIRM: confirm }, async (client) => {
    const launched = await client.callTool({ name: "computer_launch_app", arguments: { identifier: "com.apple.Notes" } })
    assert.notEqual(launched.isError, true, body(launched))
    const audit = fs.readFileSync(path.join(dataDir, "audit.jsonl"), "utf8")
    assert.ok(audit.includes('"reason":"native_approval"'), "the approval is recorded")
  })
})

test("a background click aimed at the app in front is sent as a normal click", async () => {
  await withServer(["TextEdit"], {}, async (client) => {
    await client.callTool({ name: "computer_observe", arguments: { pid: 101 } })
    const click = await client.callTool({
      name: "computer_click_ref",
      arguments: { stateId: "state-101", ref: "e3", targetPID: 101 },
    })
    assert.notEqual(click.isError, true, body(click))
    const sent = fs.readFileSync(helperLog, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      .filter((entry) => entry.method === "click_ref")
    assert.equal(sent.length, 1)
    assert.equal(sent[0].params.targetPID, undefined)
  })
})
