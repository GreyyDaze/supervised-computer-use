import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js"

const root = fileURLToPath(new URL("../../", import.meta.url))
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-window-test-"))
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = dataDir
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = path.join(dataDir, "lock")
const { grantAccess, revokeSession } = await import("../../src/policy/index.ts")
const { saveMode } = await import("../../src/core/gate.ts")
const windowAction = "computer_window_action"
const bounds = "computer_set_window_bounds"
const place = "computer_place_window"
const list = "computer_list_windows"
const helperLog = path.join(dataDir, "helper.log")
const confirmLog = path.join(dataDir, "confirm.log")
const macOnly = { skip: process.platform !== "darwin" }
const testApps = ["TextEdit", "Safari", "Terminal", "System Settings"]

async function withWindows(env: Record<string, string>, run: (client: Client) => Promise<void>) {
  for (const file of [helperLog, confirmLog]) fs.writeFileSync(file, "")
  saveMode("auto")
  const client = new Client({ name: "window-management-test", version: "1.0.0" })
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["src/core/index.ts"],
    cwd: root,
    env: {
      ...getDefaultEnvironment(),
      SUPERVISED_COMPUTER_USE_DATA_DIR: dataDir,
      SUPERVISED_COMPUTER_USE_LOCK_DIR: process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR!,
      SUPERVISED_COMPUTER_USE_NATIVE: path.join(root, "test/fixtures/fake-helper.mjs"),
      SUPERVISED_COMPUTER_USE_CONFIRM: path.join(root, "test/fixtures/fake-confirm.mjs"),
      COMPUTER_USE_HIDE_OTHERS: "0",
      FAKE_WINDOW_TEST: "1",
      FAKE_SETTINGS_TITLE: "Privacy & Security",
      FAKE_HELPER_LOG: helperLog,
      FAKE_CONFIRM_LOG: confirmLog,
      ...env,
    },
  }))
  try {
    await run(client)
  } finally {
    revokeSession("window-test")
    await client.close()
  }
}

const call = (client: Client, name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args })
type Result = Awaited<ReturnType<typeof call>>
type Window = { windowId: number; pid: number; state: string; title?: string; width: number; x: number; displayId: number; actionable?: boolean; closeAccess?: string }
type Receipt = { outcome: string; window: Window | null; budgetLeft: { steps: number; seconds: number } }
const message = (result: Result) => (result.content as Array<{ text?: string }>)[0]?.text ?? ""
const receipt = (result: Result) => result.structuredContent as unknown as Receipt
const windows = (result: Result) => (result.structuredContent as { windows: Window[] }).windows
const records = (file: string) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
const mutations = () => records(helperLog).filter(({ method }) => ["window_action", "set_window_bounds", "place_window"].includes(method))

test("window tools publish strict MCP schemas and return live receipts with sanitized window titles", macOnly, async () => {
  await withWindows({}, async (client) => {
    const tools = (await client.listTools()).tools
    assert.equal(tools.find(({ name }) => name === list)?.annotations?.readOnlyHint, true)
    assert.equal(tools.find(({ name }) => name === windowAction)?.annotations?.destructiveHint, true)
    for (const name of [list, windowAction, bounds, place]) assert.ok(tools.find((tool) => tool.name === name)?.outputSchema)

    const before = await call(client, list)
    assert.deepEqual(JSON.parse(message(before)), before.structuredContent)
    assert.equal(windows(before).some(({ state }) => state === "minimized"), false)
    assert.doesNotMatch(JSON.stringify(before.structuredContent), /sk-proj-/)
    assert.doesNotMatch(message(before), /sk-proj-/)
    const unapproved = await call(client, windowAction, { windowId: 11, action: "focus" })
    assert.equal(unapproved.isError, true)
    assert.match(message(unapproved), /No active computer-use session/)

    grantAccess({ sessionID: "window-test", apps: testApps })
    const scoped = await call(client, list, { pid: 101 })
    assert.deepEqual(windows(scoped).map(({ windowId }) => windowId), [11, 12])
    assert.deepEqual(windows(await call(client, list, { pid: 102 })).map(({ windowId }) => windowId), [21])
    for (const [name, args] of [
      [bounds, { windowId: 11 }],
      [bounds, { windowId: 11, width: 0 }],
      [windowAction, { windowId: 11, action: "quit" }],
      [place, { windowId: 11, placement: "left", pid: 102 }],
    ] as const) assert.equal((await call(client, name, args)).isError, true)
    assert.deepEqual(mutations(), [])

    const moved = await call(client, bounds, { windowId: 11, x: -200, width: 680 })
    assert.equal(moved.isError, undefined)
    assert.deepEqual(JSON.parse(message(moved)), moved.structuredContent)
    assert.equal(receipt(moved).window?.width, 680)
    assert.equal(receipt(moved).window?.x, -200)
    const tiled = await call(client, place, { windowId: 11, placement: "top_right", displayId: 8 })
    assert.equal(receipt(tiled).outcome, "adjusted")
    assert.equal(receipt(tiled).window?.displayId, 8)
    assert.equal(receipt(tiled).window?.x, 420)
    assert.equal(receipt(tiled).window?.title, undefined, "mutation receipts omit private titles")
    for (const [action, state] of [
      ["minimize", "minimized"], ["restore", "normal"], ["maximize", "maximized"],
      ["enter_full_screen", "full_screen"], ["exit_full_screen", "normal"],
    ]) {
      const result = await call(client, windowAction, { windowId: 11, action })
      assert.equal(receipt(result).window?.state, state, message(result))
    }
    assert.ok(mutations().every(({ params }) => params.windowId === 11 && params.windowToken === "token-11"))
    const beforeReplay = mutations().length
    const replay = await call(client, "computer_replay", { limit: 1, dryRun: false, confirm: true })
    assert.match(message(replay), /Window IDs are temporary/)
    assert.equal(mutations().length, beforeReplay)
  })
})

test("window commands enforce the owner, access tiers, and protected Settings", macOnly, async () => {
  await withWindows({}, async (client) => {
    grantAccess({ sessionID: "window-test", apps: testApps })
    for (const [windowId, error] of [[21, /not approved/], [31, /click-only/], [41, /Refused: this System Settings page/], [51, /view-only/]] as const) {
      const result = await call(client, bounds, { windowId, x: 40 })
      assert.equal(result.isError, true)
      assert.match(message(result), error)
    }
    assert.deepEqual(mutations(), [])
    const minimize = await call(client, windowAction, { windowId: 31, action: "minimize" })
    assert.equal(receipt(minimize).window?.state, "minimized")
  })
})

test("closing asks before dispatch and hands a save dialog to the user", macOnly, async () => {
  await withWindows({ FAKE_CONFIRM_ANSWER: "no" }, async (client) => {
    grantAccess({ sessionID: "window-test", apps: ["TextEdit"] })
    const result = await call(client, windowAction, { windowId: 11, action: "close" })
    assert.match(message(result), /declined this action/)
    assert.match(records(confirmLog).at(-1).message, /close window 11.*TextEdit/)
    assert.deepEqual(mutations(), [])
  })
  await withWindows({ FAKE_CONFIRM_ANSWER: "yes", FAKE_WINDOW_CLOSE_DIALOG: "1" }, async (client) => {
    grantAccess({ sessionID: "window-test", apps: ["TextEdit"] })
    const result = await call(client, windowAction, { windowId: 11, action: "close" })
    assert.equal(receipt(result).outcome, "needs_user")
    assert.equal(receipt(result).window?.windowId, 11)
    assert.equal(mutations().length, 1)
  })
  await withWindows({ FAKE_CONFIRM_ANSWER: "yes", FAKE_WINDOW_STALE: "1" }, async (client) => {
    grantAccess({ sessionID: "window-test", apps: ["TextEdit"] })
    const result = await call(client, windowAction, { windowId: 11, action: "close" })
    assert.equal(result.isError, true)
    assert.match(message(result), /target window changed or closed/)
    assert.equal(mutations().length, 1, "never retries against a different window")
    assert.equal(windows(await call(client, list, { pid: 101 })).length, 2)
  })
})

test("a one-window close requires consent even in skip mode and never grants app access", macOnly, async () => {
  await withWindows({ FAKE_CONFIRM_ANSWER: "yes", FAKE_NO_WINDOW_CONTROLS: "1" }, async (client) => {
    grantAccess({ sessionID: "window-test", apps: ["TextEdit"] })
    saveMode("skip")
    const listed = windows(await call(client, list))
    assert.equal(listed.find(({ windowId }) => windowId === 11)?.actionable, false)
    assert.equal(listed.find(({ windowId }) => windowId === 11)?.closeAccess, "unavailable")
    assert.equal(listed.find(({ windowId }) => windowId === 12)?.closeAccess, "available")
    assert.equal(listed.find(({ windowId }) => windowId === 21)?.closeAccess, "confirmation_required")
    assert.equal(listed.find(({ windowId }) => windowId === 51)?.closeAccess, "unavailable")
    const closed = await call(client, windowAction, { windowId: 21, action: "close" })
    assert.equal(receipt(closed).outcome, "closed", message(closed))
    assert.match(records(confirmLog).at(-1).message, /only allows closing this window/)
    assert.equal(mutations().length, 1)
    assert.match(message(await call(client, "computer_focus", { appName: "Notes" })), /not approved/)
  })
  await withWindows({ FAKE_CONFIRM_ANSWER: "no" }, async (client) => {
    grantAccess({ sessionID: "window-test", apps: ["TextEdit"] })
    assert.match(message(await call(client, windowAction, { windowId: 21, action: "close" })), /declined/)
    assert.equal(mutations().length, 0)
  })
  await withWindows({ FAKE_NO_NOTES_CLOSE: "1" }, async (client) => {
    grantAccess({ sessionID: "window-test", apps: ["TextEdit"] })
    const listed = windows(await call(client, list))
    assert.equal(listed.find(({ windowId }) => windowId === 21)?.closeAccess, "unavailable")
  })
})

test("focus reports the app actually in front and supports an exact window", macOnly, async () => {
  await withWindows({ FAKE_ACTIVATION_FAIL: "1" }, async (client) => {
    grantAccess({ sessionID: "window-test", apps: ["TextEdit"] })
    const result = await call(client, "computer_focus", { appName: "TextEdit" })
    assert.equal(result.isError, true)
    assert.match(message(result), /did not become frontmost/)
  })
  await withWindows({}, async (client) => {
    grantAccess({ sessionID: "window-test", apps: ["TextEdit"] })
    const result = await call(client, "computer_focus", { windowId: 11 })
    assert.equal(receipt(result).window?.windowId, 11)
    const pid = await call(client, "computer_focus", { appName: "com.apple.TextEdit" })
    assert.equal(JSON.parse(message(pid)).focused, true)
  })
})

test("dry runs send no window input and unverifiable operations report errors", macOnly, async () => {
  await withWindows({ COMPUTER_USE_DRY_RUN: "1" }, async (client) => {
    grantAccess({ sessionID: "window-test", apps: ["TextEdit"] })
    const result = await call(client, bounds, { windowId: 11, width: 100 })
    assert.equal(receipt(result).outcome, "dry_run")
    assert.deepEqual(mutations(), [])
  })
  await withWindows({ FAKE_WINDOW_OUTCOME: "not_applied" }, async (client) => {
    grantAccess({ sessionID: "window-test", apps: ["TextEdit"] })
    for (let i = 0; i < 3; i++) {
      const result = await call(client, windowAction, { windowId: 11, action: "focus" })
      assert.equal(result.isError, true)
      assert.equal(receipt(result).outcome, "not_applied")
    }
    const stuck = await call(client, windowAction, { windowId: 11, action: "focus" })
    assert.match(message(stuck), /Stuck detected/)
    const different = await call(client, windowAction, { windowId: 12, action: "focus" })
    assert.equal(receipt(different).window?.windowId, 12)
  })
})
