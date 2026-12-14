// Safety gate v2: the decision rules (pure), the old protected pages (regression), and the real
// MCP server with a fake helper and a fake dialog (ask, deny, handover, batch, pause).
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-gate-data-"))
const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-gate-lock-"))
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = dataDir
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = lockDir
const policy = await import("../../src/policy/index.ts")
const gate = await import("../../src/core/gate.ts")
const fakeHelper = path.join(root, "test", "fixtures", "fake-helper.mjs")
const fakeConfirm = path.join(root, "test", "fixtures", "fake-confirm.mjs")
fs.chmodSync(fakeHelper, 0o755)

type Input = Parameters<typeof gate.decideAction>[0]
const decide = (input: Partial<Input>) => gate.decideAction({ method: "click_ref", params: {}, mode: "auto", ...input })
const win = ["AXWindow", "AXApplication"]
const web = ["AXWebArea", "AXScrollArea", "AXWindow"]

// ---------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------

test("decision paths: run, ask, deny, handover", () => {
  assert.equal(decide({ target: { role: "AXButton", text: "Bold", ancestors: win } }).verdict, "run")
  assert.equal(decide({ method: "type_text", target: { role: "AXTextArea", ancestors: win } }).verdict, "run")
  const send = decide({ target: { role: "AXButton", text: "Send", ancestors: win } })
  assert.deepEqual([send.verdict, send.category, send.reversibility], ["ask", "confirm", "irreversible"])
  assert.equal(decide({ target: { role: "AXButton", text: "Buy Now", ancestors: win } }).verdict, "deny")
  assert.equal(decide({ method: "type_text", target: { role: "AXTextField", subrole: "AXSecureTextField", ancestors: win } }).verdict, "handover")
  assert.equal(decide({ method: "type_text", target: { role: "AXTextField", text: "Card number", ancestors: win } }).verdict, "handover")
})

test("unknown element or unreadable page → never run silently", () => {
  assert.equal(decide({ method: "click", target: undefined }).verdict, "ask")
  assert.equal(decide({ method: "ax_action", params: { action: "press" }, target: undefined }).verdict, "ask")
  assert.equal(decide({ inSettings: true, settingsPage: null, target: { role: "AXButton", text: "OK", ancestors: win } }).verdict, "deny")
})

test("Never list and secret handover hold in every mode, Skip included", () => {
  for (const mode of gate.MODES) {
    assert.equal(decide({ mode, target: { role: "AXCheckBox", text: "Allow full disk access", ancestors: win } }).verdict, "deny", mode)
    assert.equal(decide({ mode, inSettings: true, settingsPage: "Privacy & Security", target: { role: "AXCheckBox", text: "Terminal", ancestors: win } }).verdict, "deny", mode)
    assert.equal(decide({ mode, target: { role: "AXButton", text: "Place Order", ancestors: win } }).verdict, "deny", mode)
    assert.equal(decide({ mode, method: "type_text", target: { role: "AXTextField", subrole: "AXSecureTextField" } }).verdict, "handover", mode)
  }
  assert.equal(decide({ mode: "skip", target: { role: "AXButton", text: "Send", ancestors: win } }).verdict, "run")
  assert.equal(decide({ mode: "manual", target: { role: "AXButton", text: "Delete", ancestors: win }, hasUndo: true }).verdict, "ask")
})

test("regions: web pages and documents are untrusted, sidebars and toolbars trusted", () => {
  assert.equal(gate.regionOf({ role: "AXLink", ancestors: web }), "untrusted")
  assert.equal(gate.regionOf({ role: "AXStaticText", ancestors: ["AXTextArea", "AXScrollArea", "AXWindow"] }), "untrusted")
  assert.equal(gate.regionOf({ role: "AXTextArea", ancestors: win }), "untrusted")
  assert.equal(gate.regionOf({ role: "AXRow", ancestors: ["AXOutline", "AXScrollArea", "AXWindow"] }), "trusted")
  assert.equal(gate.regionOf({ role: "AXButton", ancestors: ["AXToolbar", "AXWindow"] }), "trusted")
  assert.equal(gate.regionOf(undefined), "unknown")
  // A link in a web page is a commit point; reading or focusing text there is not.
  assert.equal(decide({ target: { role: "AXLink", text: "Open", ancestors: web } }).verdict, "ask")
  assert.equal(decide({ target: { role: "AXStaticText", text: "hello", ancestors: web } }).verdict, "run")
})

test("reversibility: Undo makes in-app deletes reversible; send and no-Undo do not", () => {
  const del = (hasUndo?: boolean) => decide({ target: { role: "AXButton", text: "Delete", ancestors: win }, hasUndo }).reversibility
  assert.equal(del(true), "reversible")
  assert.equal(del(false), "irreversible")
  assert.equal(del(undefined), "unknown")
  assert.equal(decide({ target: { role: "AXButton", text: "Send", ancestors: win }, hasUndo: true }).reversibility, "irreversible")
  assert.equal(decide({ target: { role: "AXCheckBox", text: "Show scroll bars", ancestors: win } }).reversibility, "reversible")
  // Auto runs a commit that can be undone, asks for one that can't; Manual always asks.
  assert.equal(decide({ target: { role: "AXButton", text: "Delete", ancestors: win }, hasUndo: true }).verdict, "run")
  assert.equal(decide({ target: { role: "AXButton", text: "Delete", ancestors: win }, hasUndo: false }).verdict, "ask")
  assert.equal(decide({ target: { role: "AXButton", text: "Delete", ancestors: win }, hasUndo: undefined }).verdict, "ask")
  assert.equal(decide({ mode: "manual", target: { role: "AXButton", text: "Delete", ancestors: win }, hasUndo: true }).verdict, "ask")
})

test("keys: Return presses the default button, shortcuts their menu item", () => {
  const ret = decide({ method: "press_key", params: { key: "return" }, target: { role: "AXTextField", defaultButton: "Send", ancestors: win } })
  assert.equal(ret.verdict, "ask")
  assert.equal(decide({ method: "press_key", params: { key: "cmd+delete" }, keyItem: "Move to Trash", hasUndo: true }).category, "confirm")
  assert.equal(decide({ method: "press_key", params: { key: "cmd+b" }, keyItem: "Bold" }).verdict, "run")
  assert.equal(decide({ method: "press_key", params: { key: "return" }, target: { role: "AXTextField", ancestors: win } }).verdict, "run")
})

test("ordinary options are not mistaken for permission switches", () => {
  for (const text of ["Show all filename extensions", "Show scroll bars", "Use dark menu bar", "Key repeat rate"]) {
    assert.equal(decide({ target: { role: "AXCheckBox", text, ancestors: win } }).verdict, "run", text)
  }
})

test("regression: every page the old name list protected is still refused by the word rule", () => {
  // The list deleted in v2 (security.ts PROTECTED_PANE_TITLES). Sub-pages carry their sidebar row.
  const oldPages = [
    "Privacy & Security", "Security & Privacy", "Accessibility", "Screen & System Audio Recording", "Screen Recording",
    "Input Monitoring", "Full Disk Access", "Files & Folders", "Files and Folders", "Automation", "App Management",
    "Developer Tools", "Location Services", "Contacts", "Calendars", "Reminders", "Photos", "Microphone", "Camera",
    "Motion & Fitness", "HomeKit", "Speech Recognition", "Media & Apple Music", "Passkeys Access for Web Browsers",
    "Remote Desktop", "Analytics & Improvements", "Apple Advertising", "Users & Groups", "Touch ID & Password",
    "Login Password", "Passwords", "Lock Screen", "Login Items", "Login Items & Extensions", "Sharing", "Firewall",
    "FileVault", "Profiles", "Device Management",
    // Accounts and payments (added 2026-12-01).
    "Apple Account", "iCloud", "Wallet & Apple Pay", "Internet Accounts", "Screen Time", "Family",
  ]
  const asSeen = (page: string) => (gate.PERMISSION_WORDS.test(page) ? page : `${page} / Privacy & Security`)
  const unmatchedAlone = oldPages.filter((page) => !gate.PERMISSION_WORDS.test(page))
  // These names are only sub-pages of Privacy & Security, so the selected sidebar row names them.
  assert.deepEqual(unmatchedAlone, ["Motion & Fitness", "Media & Apple Music"])
  for (const page of oldPages) {
    for (const mode of gate.MODES) {
      const verdict = decide({ mode, inSettings: true, settingsPage: asSeen(page), method: "click_ref", target: { role: "AXCheckBox", text: "Terminal", ancestors: win } }).verdict
      assert.equal(verdict, "deny", `${page} (${mode})`)
    }
  }
  for (const page of ["Appearance", "Keyboard", "Displays", "Wallpaper", "General", "Sound", "Desktop & Dock"]) {
    assert.equal(decide({ inSettings: true, settingsPage: page, target: { role: "AXPopUpButton", text: "Accent color", ancestors: win } }).verdict, "run", page)
  }
})

test("mode defaults to auto and only accepts the three modes", () => {
  assert.equal(gate.loadMode(), "auto")
  gate.saveMode("manual")
  assert.equal(gate.loadMode(), "manual")
  assert.throws(() => gate.saveMode("off" as never))
  gate.saveMode("auto")
})

// ---------------------------------------------------------------------------
// Real MCP server, fake helper, fake dialog
// ---------------------------------------------------------------------------

type Result = Awaited<ReturnType<Client["callTool"]>>
const body = (result: Result) => (result.content as Array<{ text?: string }>)[0]?.text ?? ""
const audit = () =>
  fs.readFileSync(path.join(dataDir, "core-audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter((entry) => entry.kind === "verdict")

async function withServer(env: Record<string, string>, run: (client: Client) => Promise<void>) {
  const client = new Client({ name: "gate-test", version: "1.0.0" })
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
        SUPERVISED_COMPUTER_USE_CONFIRM: fakeConfirm,
        ...env,
      },
    }),
  )
  policy.grantAccess({ sessionID: "gate", apps: ["TextEdit"], approvedVia: "test_prompt" })
  try {
    await client.callTool({ name: "computer_observe", arguments: { pid: 101 } })
    await run(client)
  } finally {
    await client.close()
    policy.revokeSession("gate")
  }
}

const press = (client: Client, ref: string) =>
  client.callTool({ name: "computer_ax_action", arguments: { stateId: "state-101", ref, action: "press" } })

test("server: a commit asks the human; Allow runs it, Deny refuses it; both are logged", async () => {
  await withServer({ FAKE_CONFIRM_ANSWER: "yes" }, async (client) => {
    const allowed = await press(client, "e5")
    assert.notEqual(allowed.isError, true, body(allowed))
    assert.equal(audit().at(-1).human, "allow")
    assert.equal(audit().at(-1).label, "Send")
  })
  await withServer({ FAKE_CONFIRM_ANSWER: "no" }, async (client) => {
    const denied = await press(client, "e5")
    assert.equal(denied.isError, true)
    assert.match(body(denied), /declined/)
    const ordinary = await press(client, "e3")
    assert.notEqual(ordinary.isError, true, "an ordinary button needs no confirmation")
  })
})

test("server: buying is denied without asking; a web link asks", async () => {
  const log = path.join(dataDir, "confirm.log")
  fs.writeFileSync(log, "")
  await withServer({ FAKE_CONFIRM_ANSWER: "no", FAKE_CONFIRM_LOG: log }, async (client) => {
    const buy = await press(client, "e8")
    assert.match(body(buy), /buys, pays/)
    assert.equal(fs.readFileSync(log, "utf8"), "", "no dialog for a Never action")
    const link = await press(client, "e7")
    assert.equal(link.isError, true)
    assert.equal(audit().at(-1).region, "untrusted")
  })
})

test("server: each step inside computer_batch is gated; a refused step stops the batch", async () => {
  await withServer({ FAKE_CONFIRM_ANSWER: "no" }, async (client) => {
    const result = await client.callTool({
      name: "computer_batch",
      arguments: { steps: [
        { method: "ax_action", params: { stateId: "state-101", ref: "e3", action: "press" } },
        { method: "ax_action", params: { stateId: "state-101", ref: "e5", action: "press" } },
        { method: "ax_action", params: { stateId: "state-101", ref: "e3", action: "press" } },
      ] },
    })
    assert.equal(result.isError, true)
    const verdicts = audit().slice(-2)
    assert.deepEqual(verdicts.map((entry) => [entry.label, entry.verdict]), [["OK", "run"], ["Send", "ask"]])
  })
})

test("server: a password field is handed to the human, and nothing runs until they finish", async () => {
  await withServer(
    {
      FAKE_CONFIRM_ANSWER: "yes",
      FAKE_CONFIRM_DELAY: "800",
      FAKE_FOCUSED: JSON.stringify({ focused: true, pid: 101, role: "AXTextField", subrole: "AXSecureTextField", ancestors: win }),
    },
    async (client) => {
      const typing = client.callTool({ name: "computer_type", arguments: { text: "hunter2" } })
      await new Promise((resolve) => setTimeout(resolve, 300))
      const look = await client.callTool({ name: "computer_observe", arguments: { pid: 101 } })
      assert.equal(look.isError, true)
      assert.match(body(look), /Paused/)
      const typed = await typing
      assert.match(body(typed), /typedBy/)
      assert.equal(audit().at(-1).verdict, "handover")
    },
  )
  const helperLog = fs.readFileSync(path.join(dataDir, "core-audit.jsonl"), "utf8")
  assert.ok(!helperLog.includes("hunter2"), "the secret never reaches the log")
})
