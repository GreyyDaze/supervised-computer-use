// End-to-end session lifecycle through the real MCP server, with a fake native
// helper: hide other apps, arm Esc, Esc ends the session, apps come back,
// input is refused until a new approval, and the audit log names app + approver.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-lifecycle-data-"))
const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-lifecycle-lock-"))
const helperLog = path.join(dataDir, "helper.log")
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = dataDir
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = lockDir
const policy = await import("../../src/policy/index.ts")

const fakeHelper = path.join(root, "test", "fixtures", "fake-helper.mjs")
fs.chmodSync(fakeHelper, 0o755)

type Result = Awaited<ReturnType<Client["callTool"]>>
const body = (result: Result) => (result.content as Array<{ text?: string }>)[0]?.text ?? ""
const calls = () =>
  fs.existsSync(helperLog)
    ? fs.readFileSync(helperLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : []
const coreAudit = () =>
  fs.readFileSync(path.join(dataDir, "core-audit.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test("Esc ends the session, restores hidden apps, and blocks input until re-approval", async () => {
  const client = new Client({ name: "lifecycle-test", version: "1.0.0" })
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
        SUPERVISED_COMPUTER_USE_NATIVE: fakeHelper,
        COMPUTER_USE_TOOLS: "full",
        FAKE_HELPER_LOG: helperLog,
      },
    }),
  )
  try {
    policy.grantAccess({ sessionID: "s1", apps: ["TextEdit"], approvedVia: "test_prompt" })

    // 0. Without an observation, input is refused: it must never reach an arbitrary frontmost app.
    const blind = await client.callTool({ name: "computer_type", arguments: { text: "hello" } })
    assert.equal(blind.isError, true, "no observation means no input target")
    assert.match(body(blind), /Could not determine which app/)

    // 1. First input after observing the approved app: resume, arm Esc, hide everything
    // except TextEdit and the host (Terminal).
    const observed = await client.callTool({ name: "computer_observe", arguments: { appName: "TextEdit" } })
    assert.notEqual(observed.isError, true, body(observed))
    const typed = await client.callTool({ name: "computer_type", arguments: { text: "hello" } })
    assert.notEqual(typed.isError, true, body(typed))
    const started = calls().map((call) => call.method)
    assert.ok(started.includes("resume"))
    assert.deepEqual(calls().find((call) => call.method === "set_stop_armed")?.params, { armed: true })
    assert.deepEqual(calls().find((call) => call.method === "hide_apps")?.params, { pids: [102] })

    // 2. The receipt names the app, the session, and how it was approved; typed text is redacted.
    const entry = coreAudit().find((line) => line.kind === "tool" && line.method === "type_text")
    assert.equal(entry.app, "TextEdit")
    assert.equal(entry.sessionID, "s1")
    assert.equal(entry.approvedVia, "test_prompt")
    assert.deepEqual(entry.params.text, { redacted: true, length: 5 })

    // 3. The user presses Esc.
    await client.callTool({ name: "computer_type", arguments: { text: "PRESS_ESC" } })
    await wait(300)
    assert.deepEqual(policy.policyStatus("s1").grants, [], "grants revoked")
    assert.equal(policy.policyStatus().lock, null, "lock released")
    const afterStop = calls()
    assert.deepEqual(afterStop.filter((call) => call.method === "set_stop_armed").at(-1)?.params, { armed: false })
    assert.deepEqual(afterStop.find((call) => call.method === "unhide_apps")?.params, { pids: [102] })
    assert.ok(coreAudit().some((line) => line.kind === "user_stop" && line.sessionID === "s1"))

    // 4. Nothing runs until the user approves again.
    const refused = await client.callTool({ name: "computer_type", arguments: { text: "after stop" } })
    assert.equal(refused.isError, true)
    assert.match(body(refused), /No active computer-use session/)

    // 5. A new approval (new session instance, same id) resumes input.
    policy.grantAccess({ sessionID: "s1", apps: ["TextEdit"], approvedVia: "test_prompt" })
    const again = await client.callTool({ name: "computer_type", arguments: { text: "again" } })
    assert.notEqual(again.isError, true, body(again))
    assert.equal(calls().filter((call) => call.method === "resume").length, 2)

    // 6. Task completion restores hidden apps and blocks input, but keeps app approval.
    policy.revokeSession("s1", { keepGrants: true })
    await wait(2000)
    assert.equal(calls().filter((call) => call.method === "unhide_apps").length, 2)
    assert.ok(coreAudit().some((line) => line.kind === "session_end" && line.reason === "session_released"))
    assert.deepEqual(policy.checkAccess({ sessionID: "s1", apps: ["TextEdit"] }).missing, [])
    const afterRelease = await client.callTool({ name: "computer_type", arguments: { text: "after release" } })
    assert.equal(afterRelease.isError, true)
    assert.match(body(afterRelease), /No active computer-use session/)
  } finally {
    await client.close()
  }
})
