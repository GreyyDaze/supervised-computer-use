// Guard correctness: with no approval, every gated operation is refused; after
// approving one app, everything outside that grant is still refused.
// The first half checks the decision function for every gated method; the second
// half drives representative tools through the real MCP server and a fake helper.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-guard-data-"))
const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-guard-lock-"))
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = dataDir
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = lockDir

const security = await import("../../src/core/security.ts")
const policy = await import("../../src/policy/index.ts")

const TEXTEDIT = { name: "TextEdit", bundleId: "com.apple.TextEdit" }
const FINDER = { name: "Finder", bundleId: "com.apple.finder" }
const GATED = [...new Set([...security.INPUT_METHODS, ...security.APP_METHODS, ...security.SESSION_METHODS])]

test("the gated set is complete and non-empty", () => {
  assert.ok(GATED.length >= 15, `only ${GATED.length} gated methods`)
  for (const method of ["click", "click_ref", "ax_action", "type_text", "press_key", "edit_text", "launch_app", "clipboard_read", "record_start"]) {
    assert.ok(GATED.includes(method), `${method} must be gated`)
  }
})

test("with no approval, every gated method is refused", () => {
  for (const method of GATED) {
    const targets = security.SESSION_METHODS.has(method) ? [] : [TEXTEDIT]
    const result = security.decide(method, {}, targets, { grants: [] })
    assert.equal(result.ok, false, method)
    assert.equal(!result.ok && result.reason, "no_active_session", method)
  }
})

test("after approving one app, every gated method reaching another app is still refused", () => {
  const grants = [{ app: "TextEdit", level: "full" as const }]
  for (const method of security.INPUT_METHODS) {
    const result = security.decide(method, {}, [FINDER], { grants })
    assert.equal(result.ok, false, method)
    assert.equal(!result.ok && result.reason, "app_not_approved", method)
  }
  for (const method of security.APP_METHODS) {
    const result = security.decide(method, {}, [FINDER], { grants })
    assert.equal(result.ok, false, method)
    assert.equal(!result.ok && result.reason, "app_not_approved", method)
  }
  // Session-wide methods are not tied to an app: they are allowed once a session exists.
  for (const method of security.SESSION_METHODS) {
    assert.deepEqual(security.decide(method, {}, [], { grants }), { ok: true }, method)
  }
  // The approved app itself is allowed.
  for (const method of security.INPUT_METHODS) {
    assert.deepEqual(security.decide(method, {}, [TEXTEDIT], { grants }), { ok: true }, method)
  }
})

type Result = Awaited<ReturnType<Client["callTool"]>>
const body = (result: Result) =>
  (result.content as Array<{ type: string; text?: string }>).map((part) => part.text ?? "").join("\n")

async function withServer(run: (client: Client) => Promise<void>) {
  const client = new Client({ name: "guard-test", version: "1.0.0" })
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
        // Never show a real approval dialog if a test reaches the prompt path.
        SUPERVISED_COMPUTER_USE_CONFIRM: "/usr/bin/false",
        FAKE_DESKTOP_TODO: "1",
        COMPUTER_USE_HIDE_OTHERS: "0",
      },
    }),
  )
  try {
    await run(client)
  } finally {
    await client.close()
    policy.revokeSession("guard-e2e")
  }
}

test("the running server refuses gated tools before approval", async () => {
  await withServer(async (client) => {
    const seen = await client.callTool({ name: "computer_observe", arguments: { pid: 101 } })
    assert.notEqual(seen.isError, true, "perception is not gated")

    const attempts = [
      { name: "computer_type", arguments: { text: "hello", targetPID: 101 } },
      { name: "computer_key", arguments: { key: "tab", targetPID: 101 } },
      { name: "computer_click_ref", arguments: { ref: "n2" } },
      { name: "computer_ax_action", arguments: { ref: "n2", action: "press" } },
      { name: "computer_launch_app", arguments: { identifier: "Notes" } },
      { name: "computer_clipboard_read", arguments: {} },
      { name: "computer_record_start", arguments: {} },
      { name: "computer_window_action", arguments: { windowId: 11, action: "minimize" } },
    ]
    for (const attempt of attempts) {
      const result = await client.callTool(attempt)
      assert.equal(result.isError, true, `${attempt.name} must be refused: ${body(result)}`)
    }
  })
})

test("the running server still refuses apps outside the one approved app", async () => {
  await withServer(async (client) => {
    policy.grantAccess({ sessionID: "guard-e2e", apps: ["TextEdit"] })
    await client.callTool({ name: "computer_observe", arguments: { pid: 105 } })
    // launch_app is left out here: when an app is not approved, that tool asks the user
    // right away (by design), which a test must not do.
    for (const attempt of [
      { name: "computer_type", arguments: { text: "hello", targetPID: 105 } },
      { name: "computer_click_ref", arguments: { ref: "f-list" } },
    ]) {
      const result = await client.callTool(attempt)
      assert.equal(result.isError, true, `${attempt.name} must be refused: ${body(result)}`)
      assert.match(body(result), /not approved/i, attempt.name)
    }
  })
})
