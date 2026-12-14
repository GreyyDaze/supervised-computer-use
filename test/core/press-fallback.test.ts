import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-press-data-"))
const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-press-lock-"))
const log = path.join(dataDir, "helper.log")
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = dataDir
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = lockDir
const policy = await import("../../src/policy/index.ts")
const fakeHelper = path.join(root, "test", "fixtures", "fake-helper.mjs")
fs.chmodSync(fakeHelper, 0o755)

type Result = Awaited<ReturnType<Client["callTool"]>>
const body = (result: Result) => JSON.parse((result.content as Array<{ text?: string }>)[0]?.text ?? "{}")
const sent = () => fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line).method as string)

test("press: real press for buttons, a click for elements without a press action or when press fails", async () => {
  policy.grantAccess({ sessionID: "press", apps: ["TextEdit"], approvedVia: "test_prompt" })
  const client = new Client({ name: "press-fallback-test", version: "1.0.0" })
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
        FAKE_HELPER_LOG: log,
      },
    }),
  )
  try {
    const observed = await client.callTool({ name: "computer_observe", arguments: { pid: 101 } })
    assert.notEqual(observed.isError, true, JSON.stringify(observed.content))
    const press = async (ref: string) => {
      fs.writeFileSync(log, "")
      const result = await client.callTool({ name: "computer_ax_action", arguments: { stateId: "state-101", ref, action: "press" } })
      assert.notEqual(result.isError, true, JSON.stringify(result.content))
      return { result: body(result), methods: sent() }
    }

    const button = await press("e3")
    assert.ok(button.methods.includes("ax_action") && !button.methods.includes("click_ref"), "a button is pressed, not clicked")

    const label = await press("e2")
    assert.equal(label.result.pressedBy, "click")
    assert.ok(label.methods.includes("click_ref") && !label.methods.includes("ax_action"), "text is clicked directly")

    const broken = await press("e4")
    assert.equal(broken.result.pressedBy, "click")
    assert.deepEqual(broken.methods.filter((m) => m === "ax_action" || m === "click_ref"), ["ax_action", "click_ref"], "press tried, then click")
  } finally {
    await client.close()
    policy.revokeSession("press")
  }
})
