// An approved System Settings session still cannot operate privacy/security pages
// (including the agent's own Accessibility / Screen Recording switches). Real MCP
// server, fake native helper that reports which System Settings page is open.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-protected-data-"))
const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-protected-lock-"))
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = dataDir
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = lockDir
const policy = await import("../../src/policy/index.ts")
const security = await import("../../src/core/security.ts")
const gate = await import("../../src/core/gate.ts")
const fakeHelper = path.join(root, "test", "fixtures", "fake-helper.mjs")
fs.chmodSync(fakeHelper, 0o755)

type Result = Awaited<ReturnType<Client["callTool"]>>
const body = (result: Result) => (result.content as Array<{ text?: string }>)[0]?.text ?? ""

async function typeOnPage(page: string): Promise<Result> {
  const client = new Client({ name: "protected-settings-test", version: "1.0.0" })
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
        FAKE_SETTINGS_TITLE: page,
      },
    }),
  )
  try {
    const observed = await client.callTool({ name: "computer_observe", arguments: { appName: "System Settings" } })
    assert.notEqual(observed.isError, true, body(observed))
    return await client.callTool({ name: "computer_type", arguments: { text: "1" } })
  } finally {
    await client.close()
  }
}

test("protected pages: rule matches privacy/security titles, fails closed on unknown", () => {
  for (const title of ["Screen & System Audio Recording", "Accessibility", "Privacy & Security", "Users & Groups", "Touch ID & Password", "Login Items & Extensions", "Sharing", "FileVault"]) {
    assert.ok(security.isProtectedSettingsPane(title), title)
  }
  for (const title of ["Apple Account", "Jordan Lee, Apple Account", "iCloud", "Wallet & Apple Pay", "Internet Accounts", "Screen Time", "Family"]) {
    assert.ok(security.isProtectedSettingsPane(title), title)
  }
  for (const title of ["Appearance", "Keyboard", "Displays", "Wallpaper", "General", "Game Center", "Sound"]) {
    assert.ok(!security.isProtectedSettingsPane(title), title)
  }
  assert.ok(security.isProtectedSettingsPane(undefined))
  assert.ok(security.isProtectedSettingsPane(""))
  assert.ok(security.isSystemSettings({ name: "System Settings", bundleId: "com.apple.systempreferences" }))
  assert.ok(!security.isSystemSettings({ name: "TextEdit", bundleId: "com.apple.TextEdit" }))
})

test("approved System Settings: input refused on the Screen Recording page, allowed on Appearance", async () => {
  policy.grantAccess({ sessionID: "settings", apps: ["System Settings"], approvedVia: "test_prompt" })
  try {
    const blocked = await typeOnPage("Screen & System Audio Recording")
    assert.equal(blocked.isError, true)
    assert.match(body(blocked), /privacy, security, permissions, accounts or payments/)

    const unreadable = await typeOnPage("")
    assert.equal(unreadable.isError, true, "unknown page fails closed")

    const allowed = await typeOnPage("Appearance")
    assert.notEqual(allowed.isError, true, body(allowed))

    const audit = fs.readFileSync(path.join(dataDir, "core-audit.jsonl"), "utf8")
    assert.ok(audit.includes('"verdict":"deny","reason":"permission_page:Screen & System Audio Recording"'))
    assert.ok(audit.includes('"page":"Screen & System Audio Recording"'))
  } finally {
    policy.revokeSession("settings")
  }
})

test("on a protected page, only a press or click on a non-privacy sidebar item is allowed", () => {
  const sidebar = ["AXOutline", "AXScrollArea", "AXWindow"]
  const run = (method: string, params: Record<string, unknown>, target: Record<string, unknown> | undefined) =>
    gate.decideAction({ method, params, mode: "skip", inSettings: true, settingsPage: "Privacy & Security", target }).verdict
  const press = { action: "press" }
  // A rule, not a list: any sidebar page that is not a privacy page, including ones no list knows.
  assert.equal(run("ax_action", press, { role: "AXStaticText", text: "Appearance", ancestors: sidebar }), "run")
  assert.equal(run("click_ref", {}, { role: "AXRow", text: "Keyboard", ancestors: sidebar }), "run")
  assert.equal(run("click", {}, { role: "AXStaticText", text: "Some Future Page", ancestors: sidebar }), "run")
  // Privacy pages, non-sidebar elements, switches, other actions and unknown targets stay blocked.
  assert.equal(run("click_ref", {}, { role: "AXStaticText", text: "Privacy & Security", ancestors: sidebar }), "deny")
  assert.equal(run("click_ref", {}, { role: "AXStaticText", text: "Screen & System Audio Recording", ancestors: sidebar }), "deny")
  assert.equal(run("click_ref", {}, { role: "AXRow", text: "Terminal", ancestors: ["AXTable", "AXWindow"] }), "deny", "a row in the permission list")
  assert.equal(run("ax_action", press, { role: "AXCheckBox", text: "Appearance", ancestors: sidebar }), "deny")
  assert.equal(run("ax_action", { action: "set_value" }, { role: "AXStaticText", text: "Appearance", ancestors: sidebar }), "deny")
  assert.equal(run("type_text", {}, { role: "AXTextField", ancestors: sidebar }), "deny")
  assert.equal(run("ax_action", press, undefined), "deny")
})
