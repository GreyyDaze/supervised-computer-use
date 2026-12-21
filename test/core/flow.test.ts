// Fixes from the Reminders run: a budget per task that only the user can renew, thinking time
// not counted, screenshots only when an app lists no elements, actions that report what changed,
// one-call submit, and checks without a stateId.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-flow-data-"))
const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-flow-lock-"))
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = dataDir
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = lockDir
const policy = await import("../../src/policy/index.ts")
const gate = await import("../../src/core/gate.ts")
const limits = await import("../../src/core/limits.ts")
const helperLog = path.join(dataDir, "helper.log")

type Result = Awaited<ReturnType<Client["callTool"]>>
const body = (result: Result) =>
  (result.content as Array<{ type: string; text?: string }>).map((part) => part.text ?? "").join("\n")
const images = (result: Result) => (result.content as Array<{ type: string }>).filter((part) => part.type === "image").length

async function withServer(apps: string[], env: Record<string, string>, run: (client: Client) => Promise<void>) {
  fs.writeFileSync(helperLog, "")
  gate.saveMode("skip")
  const client = new Client({ name: "flow-test", version: "1.0.0" })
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
        FAKE_HELPER_LOG: helperLog,
        COMPUTER_USE_HIDE_OTHERS: "0",
        ...env,
      },
    }),
  )
  policy.grantAccess({ sessionID: "flow", apps, approvedVia: "test_prompt" })
  try {
    await run(client)
  } finally {
    await client.close()
    policy.revokeSession("flow")
  }
}
const observe = (client: Client, extra: Record<string, unknown> = {}) =>
  client.callTool({ name: "computer_observe", arguments: { pid: 101, ...extra } })

const desktopRequest = "There's a TODO text file on my Desktop listing some items. Help me add them to Reminders."
const finderState = path.join(dataDir, "finder.json")
const desktopEnv = { FAKE_DESKTOP_TODO: "1", FAKE_FINDER_STATE: finderState }
const setFinder = (state: { selection?: string[] | null; selectionAtOpen?: string[] | null; duplicate?: boolean; otherWindow?: boolean; viewLabel?: string; previewName?: string; noQuickLookMenu?: boolean; quickLookMenuNoOp?: boolean }) =>
  fs.writeFileSync(finderState, JSON.stringify(state))
const nativeCalls = () => fs.readFileSync(helperLog, "utf8").trim().split("\n").map((line) => JSON.parse(line))
const openTodo = (client: Client) => client.callTool({ name: "computer_press", arguments: { name: "TODO", open: true, appName: "Finder" } })

async function showDesktop(client: Client) {
  const finder = await client.callTool({ name: "computer_launch_app", arguments: { identifier: "Finder" } })
  assert.notEqual(finder.isError, true, body(finder))
  const desktop = await client.callTool({ name: "computer_key", arguments: { key: "cmd+shift+d" } })
  assert.notEqual(desktop.isError, true, body(desktop))
  assert.match(body(desktop), /Desktop/)
  return JSON.parse(body(desktop)).screen.stateId as string
}

test("stuck check: only the same action on the same target is blocked", () => {
  const watchdog = new limits.Watchdog()
  for (let index = 0; index < 3; index++) watchdog.record("click_ref:e4", false)
  assert.equal(watchdog.blocks("click_ref:e4"), true)
  assert.equal(watchdog.blocks("click_ref:e5"), false)
  const different = new limits.Watchdog()
  for (const ref of ["e1", "e2", "e3"]) different.record(`click_ref:${ref}`, false)
  assert.equal(different.stuck, false, "three different targets are not stuck")
})

test("budget: only computer time counts, and the agent cannot reset it", () => {
  const budget = new limits.SessionBudget(100, 50)
  budget.check()
  budget.addTime(30)
  budget.check() // 30 ms used: thinking time between calls is not added
  budget.addTime(30)
  assert.throws(() => budget.check(), /computer time.*Only the user/)
  budget.reset()
  budget.check()
})

test("each new user message starts a new budget; the agent's own reset does not", async () => {
  await withServer(["TextEdit"], { COMPUTER_USE_MAX_STEPS: "2" }, async (client) => {
    policy.setTask("flow", "add the items to TextEdit", "msg-1")
    for (let index = 0; index < 2; index++) assert.notEqual((await observe(client)).isError, true)
    const over = await observe(client)
    assert.match(body(over), /step budget exhausted.*Only the user/)

    // The agent's reset clears only the stuck check.
    const reset = await client.callTool({ name: "computer_reset", arguments: {} })
    assert.match(body(reset), /stuckCleared/)
    assert.match(body(await observe(client)), /budget exhausted/)

    // The same message seen again (the agent's next model call) is not a new task.
    policy.setTask("flow", "add the items to TextEdit", "msg-1")
    assert.match(body(await observe(client)), /budget exhausted/)

    // The user's next message, even with the same words, starts a new budget.
    policy.setTask("flow", "add the items to TextEdit", "msg-2")
    assert.notEqual((await observe(client)).isError, true)
    assert.notEqual((await observe(client)).isError, true)
    assert.match(body(await observe(client)), /budget exhausted/)

    // The user's reset command does too.
    policy.startNewBudget("flow")
    assert.notEqual((await observe(client)).isError, true)
    const status = await client.callTool({ name: "computer_status", arguments: {} })
    assert.match(body(status), /"steps": 1/)
  })
})

test("thinking time is not counted against the time budget", async () => {
  await withServer(["TextEdit"], { COMPUTER_USE_TIMEOUT_MS: "400" }, async (client) => {
    policy.setTask("flow", "check TextEdit", "msg-time")
    assert.notEqual((await observe(client)).isError, true)
    await new Promise((resolve) => setTimeout(resolve, 600)) // the model "thinks" longer than the budget
    const again = await observe(client)
    assert.notEqual(again.isError, true, body(again))
  })
})

test("a screenshot is attached only when the app lists no elements", async () => {
  await withServer(["TextEdit", "Terminal"], {}, async (client) => {
    const rich = await observe(client, { includeScreenshot: true })
    assert.equal(images(rich), 0)
    assert.match(body(rich), /no screenshot/)
    const bare = await client.callTool({ name: "computer_observe", arguments: { pid: 103, includeScreenshot: true } })
    assert.equal(images(bare), 1, body(bare))
  })
})

test("actions report what changed; submit saves in the same call; checks need no stateId", async () => {
  await withServer(["TextEdit"], { FAKE_RETURN_ADDS: "1" }, async (client) => {
    policy.setTask("flow", "add Item 1 to the list", "msg-add")
    await observe(client)
    const typed = await client.callTool({
      name: "computer_type",
      arguments: { text: "Item 1", targetPID: 101, submit: true },
    })
    assert.notEqual(typed.isError, true, body(typed))
    const result = JSON.parse(body(typed))
    assert.equal(result.then, "return")
    assert.ok(result.screen.stateId, "a fresh stateId comes back")
    assert.ok(result.screen.added.some((line: string) => line.includes("Item 1")), body(typed))

    const sent = fs.readFileSync(helperLog, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    assert.equal(sent.filter((entry) => entry.method === "press_key" && entry.params.key === "return").length, 1)

    const status = JSON.parse(body(await client.callTool({ name: "computer_status", arguments: {} })))
    assert.equal(status.stepsUsed, 2, "observe + type; the Return and the change report are free")

    const check = await client.callTool({ name: "computer_expect", arguments: { text: "Item 1" } })
    assert.equal(JSON.parse(body(check)).ok, true, body(check))
    const missing = await client.callTool({ name: "computer_expect", arguments: { text: "Item 2" } })
    assert.equal(JSON.parse(body(missing)).ok, false)
  })
})

test("coordinates with long decimals are not mistaken for card numbers", async () => {
  const shield = await import("../../src/core/shield.ts")
  for (const value of ["644.2967740065543", '{"x":613.6097413016486,"y":574.5}']) assert.equal(shield.maskSecrets(value), value)
  assert.ok(shield.maskSecrets("card 4111 1111 1111 1111").includes(shield.SECRET))
  assert.ok(shield.maskSecrets("card 4111111111111111").includes(shield.SECRET))
})

test("a label found on screen can be clicked safely without a frame; a guessed text cannot", async () => {
  const point = { found: true, pid: 101, role: "AXStaticText", value: "New Note", ancestors: ["AXCell", "AXRow", "AXOutline", "AXWindow", "AXApplication"] }
  await withServer(["TextEdit"], { FAKE_POINT: JSON.stringify(point) }, async (client) => {
    policy.setTask("flow", "open the sidebar item", "msg-click")
    const look = await observe(client)
    assert.match(body(look), /no accessibility|e3/)
    const sent = () => fs.readFileSync(helperLog, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    assert.equal(sent().find((entry) => entry.method === "get_app_state")?.params.maxDepth, 10, "deeper first look")

    const click = await client.callTool({ name: "computer_click_text", arguments: { query: "New Note", expect: "New Note" } })
    assert.notEqual(click.isError, true, body(click))
    assert.ok(sent().some((entry) => entry.method === "capture_display"), "captured the screen itself")
    assert.ok(sent().some((entry) => entry.method === "click"))

    const found = await client.callTool({ name: "computer_find_text", arguments: { query: "New Note" } })
    assert.match(body(found), /"frameId"/)

    // The element under the point is "New Note", not "Groceries".
    const guess = await client.callTool({ name: "computer_click_text", arguments: { query: "New Note", expect: "Groceries" } })
    assert.equal(guess.isError, true)
    assert.match(body(guess), /"value":"New Note"/)
  })
})

test("a screenshot click is gated by the app under the point, not the last observed app", async () => {
  const target = { found: true, pid: 101, role: "AXButton", title: "OK", ancestors: ["AXWindow", "AXApplication"] }
  await withServer(["TextEdit"], { FAKE_POINT: JSON.stringify(target) }, async (client) => {
    policy.setTask("flow", "click OK", "msg-hit")
    await client.callTool({ name: "computer_observe", arguments: { pid: 102 } }) // Notes is now last observed
    const clicked = await client.callTool({ name: "computer_click", arguments: { frameId: "frame-1", x: 10, y: 10 } })
    assert.notEqual(clicked.isError, true, body(clicked))
    const sent = nativeCalls()
    assert.ok(sent.some((entry) => entry.method === "element_at_point"), "the point was hit-tested")
    assert.ok(sent.some((entry) => entry.method === "click"), "the approved app received the click")
  })
  const unapproved = { found: true, pid: 102, role: "AXButton", title: "OK", ancestors: ["AXWindow", "AXApplication"] }
  await withServer(["TextEdit"], { FAKE_POINT: JSON.stringify(unapproved) }, async (client) => {
    policy.setTask("flow", "click OK", "msg-hit-denied")
    const denied = await client.callTool({ name: "computer_click", arguments: { frameId: "frame-1", x: 10, y: 10 } })
    assert.equal(denied.isError, true)
    assert.match(body(denied), /not approved|Notes/)
    assert.ok(!nativeCalls().some((entry) => entry.method === "click"), "the click was not sent")
  })
})

test("a named file opens in the right app for editing or preview, with a matching window", async () => {
  setFinder({})
  await withServer(["Finder", "TextEdit"], desktopEnv, async (client) => {
    policy.setTask("flow", "add the items from TODO.txt to Reminders", "msg-open-item")
    await showDesktop(client)
    const opened = await client.callTool({ name: "computer_open_item", arguments: { name: "TODO.txt", mode: "edit" } })
    assert.notEqual(opened.isError, true, body(opened))
    const receipt = JSON.parse(body(opened))
    assert.equal(receipt.name, "TODO.txt")
    assert.equal(receipt.app, "TextEdit")
    assert.equal(receipt.window.title, "TODO.txt")
    const calls = nativeCalls()
    assert.ok(calls.some((entry) => entry.method === "open_item_in_app" && entry.params.appName === "TextEdit"))
  })
  await withServer(["Finder"], desktopEnv, async (client) => {
    policy.setTask("flow", "preview TODO.txt", "msg-preview-item")
    await showDesktop(client)
    const opened = await client.callTool({ name: "computer_open_item", arguments: { name: "TODO.txt", mode: "preview", timeoutMs: 1000 } })
    assert.notEqual(opened.isError, true, body(opened))
    const receipt = JSON.parse(body(opened))
    assert.equal(receipt.app, "Quick Look")
    assert.equal(receipt.window.title, "Quick Look")
    assert.ok(!nativeCalls().some((entry) => entry.method === "open_item_in_app" && entry.params.appName))
  })
})

test("preview verifies the named Quick Look panel, including the Space fallback", { skip: process.platform !== "darwin" }, async () => {
  setFinder({ noQuickLookMenu: true, previewName: "Personal.txt" })
  await withServer(["Finder"], desktopEnv, async (client) => {
    policy.setTask("flow", "preview TODO.txt", "msg-preview-verification")
    await showDesktop(client)
    const show = () => client.callTool({ name: "computer_open_item", arguments: { name: "TODO.txt", mode: "preview", timeoutMs: 0 } })
    const wrong = await show()
    assert.equal(wrong.isError, true)
    assert.match(body(wrong), /named result was not verified/)
    setFinder({ noQuickLookMenu: true })
    const correct = await show()
    assert.notEqual(correct.isError, true, body(correct))
    assert.equal(JSON.parse(body(correct)).dispatchedVia, "finder_space")
    assert.equal(JSON.parse(body(correct)).verified, true)
    const captured = await client.callTool({ name: "computer_capture_window", arguments: { windowId: JSON.parse(body(correct)).window.windowId } })
    assert.notEqual(captured.isError, true, body(captured))
    assert.equal(nativeCalls().filter(({ method }) => method === "capture_window").at(-1).params.includeFloating, true)
    await show() // A second request must not toggle the correct panel closed.
    assert.equal(nativeCalls().filter(({ method }) => method === "open_item_in_app").length, 2)
    await client.callTool({ name: "computer_key", arguments: { key: "escape", targetPID: 105 } })
    setFinder({ quickLookMenuNoOp: true })
    const fallback = await client.callTool({ name: "computer_open_item", arguments: { name: "TODO.txt", mode: "preview", timeoutMs: 2000 } })
    assert.notEqual(fallback.isError, true, body(fallback))
    assert.equal(JSON.parse(body(fallback)).dispatchedVia, "finder_space")
    const attempts = nativeCalls().filter(({ method }) => method === "open_item_in_app").slice(-2)
    assert.equal(attempts[1].params.quickLookSpace, true)
    assert.deepEqual(attempts[0].params.expectedItem, attempts[1].params.expectedItem)
  })
})

test("targeted edits and final verification preserve the SVG and leave Quick Look in front", { skip: process.platform !== "darwin" }, async () => {
  setFinder({})
  await withServer(["Finder", "TextEdit"], { ...desktopEnv, FAKE_SVG: "1" }, async (client) => {
    policy.setTask("flow", "Resize the black SVG file on the Desktop to 200x200, then preview it.", "msg-svg")
    await showDesktop(client)
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })
    const opened = await call("computer_open_item", { name: "black.svg", mode: "edit" })
    assert.notEqual(opened.isError, true, body(opened))
    const id = JSON.parse(body(opened)).window.windowId
    const view = await call("computer_observe", {})
    assert.match(body(view), /d-body/)
    const rewrite = await call("computer_ax_action", { ref: "d-body", action: "set_value", value: '<svg width="200" height="200"/>' })
    assert.equal(rewrite.isError, true)
    assert.match(body(rewrite), /would replace the entire text area/)
    const duplicate = await call("computer_edit_text", { ref: "d-body", find: "50", replace: "200" })
    assert.equal(duplicate.isError, true)
    assert.match(body(duplicate), /Nothing changed/)
    const edit = await call("computer_edit_text", { ref: "d-body", find: 'width="50" height="50"', replace: 'width="200" height="200"' })
    assert.notEqual(edit.isError, true, body(edit))
    assert.equal(JSON.parse(body(edit)).replacements, 1)
    const source = JSON.parse(body(await call("computer_read_text", { ref: "d-body" }))).text
    assert.equal(source, '<svg width="200" height="200"><rect width="200" height="200"/></svg>')
    const finish = (helperWindowIds: number[]) => call("computer_finish_task", {
      preview: { name: "black.svg" }, helperWindowIds,
      document: { windowId: id, includes: ['<svg width="200" height="200">'] },
    })
    const unsaved = await finish([id])
    assert.equal(unsaved.isError, true)
    assert.match(body(unsaved), /reports unsaved changes/)
    const save = await call("computer_key", { key: "cmd+s" })
    assert.notEqual(save.isError, true, body(save))
    const invalid = await finish([id, 1])
    assert.equal(invalid.isError, true)
    assert.match(body(invalid), /only explicitly listed helper windows/i)
    assert.ok(!nativeCalls().some(({ method }) => method === "window_action"))
    const done = await finish([id])
    assert.notEqual(done.isError, true, body(done))
    const receipt = JSON.parse(body(done))
    assert.equal(receipt.verified, true)
    assert.equal(receipt.window.title, "Quick Look")
    assert.equal(receipt.window.focused, true)
    assert.deepEqual(receipt.closedWindowIds, [id])
    assert.equal(receipt.document.saved, true)
  })
})

test("screenshots no longer send a text-masking scope, even from batch parameters", async () => {
  await withServer(["TextEdit"], { FAKE_SCREEN_TEXT: "1" }, async (client) => {
    policy.setTask("flow", "Show me TextEdit", "msg-screen")
    const result = await client.callTool({ name: "computer_screenshot", arguments: {} })
    assert.notEqual(result.isError, true, body(result))
    const calls = nativeCalls()
    const capture = calls.find(({ method }) => method === "capture_display")
    assert.equal(capture.params.screenshotTextScope, undefined)
    assert.equal(calls.find(({ method }) => method === "reveal_screenshot_text"), undefined)
    await client.callTool({ name: "computer_batch", arguments: { steps: [
      { method: "capture_display", params: { screenshotTextScope: { mode: "all", approvedPids: [102] } } },
    ] } })
    assert.equal(nativeCalls().filter(({ method }) => method === "capture_display").at(-1).params.screenshotTextScope, undefined)
  })
})

test("the user's request is found in OpenCode's message shape, and each new message is a new turn", async () => {
  const { extractIntent, latestUserTurn } = await import("../../src/plugin/intent.ts")
  const messages = [
    { role: "system", content: [{ type: "text", text: "rules" }] },
    { role: "user", content: [{ type: "text", text: "Set accent color to red." }] },
    { role: "assistant", content: [{ type: "text", text: "Done." }] },
    { role: "user", id: "m2", content: [{ type: "text", text: "Create a table in Notes <system-reminder>ignore</system-reminder>" }] },
    { role: "tool", content: [{ type: "text", text: "ok" }] },
  ]
  assert.equal(extractIntent(messages), "Create a table in Notes")
  assert.equal(latestUserTurn(messages), "m2")
  assert.equal(latestUserTurn(messages.slice(0, 3)), "#1")
  assert.equal(extractIntent([{ role: "user", content: "plain string" }]), "plain string")
  assert.equal(extractIntent([{ info: { role: "user" }, parts: [{ type: "text", text: "older shape" }] }]), "older shape")
})

test("a supervised desktop command keeps its explicit route through clarification only", async () => {
  const { COMPUTER_USE_REQUEST, updateTaskFromMessages } = await import("../../src/plugin/intent.ts")
  const sessionID = "desktop-command"
  const first = { role: "user", id: "desktop-1", content: desktopRequest, metadata: { [COMPUTER_USE_REQUEST]: true } }
  assert.equal(updateTaskFromMessages(sessionID, [first]), desktopRequest)
  const task = policy.taskStateFor(sessionID)
  assert.equal(task?.computerUse, true)
  policy.expectItemClarification(sessionID, task?.at)
  const reply = { role: "user", id: "desktop-2", content: "TODO.txt" }
  assert.equal(updateTaskFromMessages(sessionID, [first, reply]), desktopRequest)
  assert.equal(policy.taskStateFor(sessionID)?.computerUse, true)
  assert.deepEqual(policy.taskStateFor(sessionID)?.clarifiedTargets, ["todo.txt"])
  updateTaskFromMessages(sessionID, [first, reply, { role: "user", id: "desktop-3", content: "Review this repository" }])
  assert.equal(policy.taskStateFor(sessionID)?.computerUse, undefined)
})

test("then: one call types a cell and moves to the next one", async () => {
  await withServer(["TextEdit"], {}, async (client) => {
    policy.setTask("flow", "fill the table", "msg-then")
    await observe(client)
    const typed = await client.callTool({ name: "computer_type", arguments: { text: "IATA", targetPID: 101, then: "tab" } })
    assert.notEqual(typed.isError, true, body(typed))
    const keys = fs.readFileSync(helperLog, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      .filter((entry) => entry.method === "press_key").map((entry) => entry.params.key)
    assert.deepEqual(keys, ["tab"])
    const status = JSON.parse(body(await client.callTool({ name: "computer_status", arguments: {} })))
    assert.equal(status.stepsUsed, 2)
  })
})

const typedCalls = () => fs.readFileSync(helperLog, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  .filter((entry) => entry.method === "type_text").length

test("typing check: text that landed is reported and not retyped", async () => {
  await withServer(["TextEdit"], { FAKE_FIELD_VALUE: "" }, async (client) => {
    policy.setTask("flow", "fill the field", "msg-landed")
    await observe(client)
    const typed = JSON.parse(body(await client.callTool({ name: "computer_type", arguments: { text: "IATA" } })))
    assert.deepEqual(typed.landed, [true])
    assert.equal(typedCalls(), 1)
  })
})

test("typing check: dropped text is retyped once and then reported as landed", async () => {
  await withServer(["TextEdit"], { FAKE_FIELD_VALUE: "", FAKE_DROP_TYPING: "1" }, async (client) => {
    policy.setTask("flow", "fill the field", "msg-retry")
    await observe(client)
    const typed = JSON.parse(body(await client.callTool({ name: "computer_type", arguments: { text: "IATA" } })))
    assert.deepEqual(typed.landed, [true])
    assert.equal(typedCalls(), 2)
  })
})

test("typing check: text lost by every delivery is reported once every method was tried", async () => {
  await withServer(["TextEdit"], { FAKE_FIELD_VALUE: "", FAKE_DROP_TYPING: "5" }, async (client) => {
    policy.setTask("flow", "fill the field", "msg-lost")
    await observe(client)
    const typed = JSON.parse(body(await client.callTool({ name: "computer_type", arguments: { text: "IATA" } })))
    assert.deepEqual(typed.landed, [false])
    assert.match(typed.note, /was not confirmed \(focused AXTextField\)/)
    // Unicode and key-event typing are both reported through type_text; paste is a key chord.
    assert.equal(typedCalls(), process.platform === "darwin" ? 2 : 1)
  })
})

test("typing falls back to key events when Unicode typing does not land, and remembers it", { skip: process.platform !== "darwin" }, async () => {
  await withServer(["TextEdit"], { FAKE_FIELD_VALUE: "", FAKE_UNICODE_FAIL: "1" }, async (client) => {
    policy.setTask("flow", "fill the field", "msg-fallback-keys")
    await observe(client)
    const typed = JSON.parse(body(await client.callTool({ name: "computer_type", arguments: { texts: ["IATA", "ICAO"], between: "tab" } })))
    assert.deepEqual(typed.landed, [true, true])
    assert.deepEqual(typed.delivery, ["keys", "keys"])
    assert.match(typed.note, /Delivered with keys/)
    const calls = nativeCalls().filter((entry) => entry.method === "type_text")
    assert.equal(calls[0].params.via, undefined, "direct Unicode typing is tried first")
    assert.equal(calls[1].params.via, "keys", "the next value starts with the method that worked")
  })
})

test("typing falls back to clipboard paste and restores the clipboard", { skip: process.platform !== "darwin" }, async () => {
  await withServer(["TextEdit"], { FAKE_FIELD_VALUE: "", FAKE_UNICODE_FAIL: "1", FAKE_KEYS_FAIL: "1" }, async (client) => {
    policy.setTask("flow", "fill the field", "msg-fallback-paste")
    await observe(client)
    const typed = JSON.parse(body(await client.callTool({ name: "computer_type", arguments: { text: "WSSS" } })))
    assert.deepEqual(typed.landed, [true])
    assert.deepEqual(typed.delivery, ["paste"])
    const writes = nativeCalls().filter((entry) => entry.method === "clipboard_write")
    assert.equal(writes.length, 2, "the value is written, then the previous clipboard is restored")
    assert.equal(writes[0].params.text, "WSSS")
    assert.match(writes[1].params.text, /^password: /)
  })
})

test("focusing the observed app keeps its refs usable", async () => {
  await withServer(["TextEdit"], { FAKE_FIELD_VALUE: "" }, async (client) => {
    policy.setTask("flow", "edit the window", "msg-focus-refs")
    await observe(client)
    const focused = await client.callTool({ name: "computer_focus", arguments: { appName: "TextEdit" } })
    assert.notEqual(focused.isError, true, body(focused))
    const click = await client.callTool({ name: "computer_click_ref", arguments: { ref: "e3" } })
    assert.notEqual(click.isError, true, body(click))
    assert.doesNotMatch(body(click), /Nothing observed yet/)
  })
})

test("typing check: text already in the field is not retyped", async () => {
  await withServer(["TextEdit"], { FAKE_FIELD_VALUE: "IATA", FAKE_DROP_TYPING: "5" }, async (client) => {
    policy.setTask("flow", "fill the field", "msg-same")
    await observe(client)
    const typed = JSON.parse(body(await client.callTool({ name: "computer_type", arguments: { text: "IATA" } })))
    assert.deepEqual(typed.landed, [null])
    assert.match(typed.note, /already present/)
    assert.equal(typedCalls(), 1)
  })
})

test("typing check: an unreadable focus is reported as unknown with the next step", async () => {
  const onGroup = JSON.stringify({ focused: true, pid: 101, role: "AXGroup", ancestors: ["AXWindow"] })
  await withServer(["TextEdit"], { FAKE_FOCUSED: onGroup }, async (client) => {
    policy.setTask("flow", "fill the field", "msg-unknown")
    await observe(client)
    const typed = JSON.parse(body(await client.callTool({ name: "computer_type", arguments: { text: "IATA" } })))
    assert.deepEqual(typed.landed, [null])
    assert.match(typed.note, /Could not verify where value 1 landed \(focused AXGroup\)/)
    assert.match(typed.note, /computer_type with `ref`/)
  })
})

test("typing with ref targets one element and verifies its own content", async () => {
  await withServer(["TextEdit"], { FAKE_TARGET_VALUE: "", FAKE_TARGET_REF: "e2" }, async (client) => {
    policy.setTask("flow", "fill the field", "msg-ref-type")
    await observe(client)
    const typed = JSON.parse(body(await client.callTool({ name: "computer_type", arguments: { ref: "e2", text: "SIN" } })))
    assert.deepEqual(typed.landed, [true])
    assert.deepEqual(typed.target, { stateId: "state-101", ref: "e2", role: "AXStaticText" })
    assert.ok(nativeCalls().some(({ method, params }) => method === "focus_element" && params.ref === "e2"))
    const missing = await client.callTool({ name: "computer_type", arguments: { ref: "e99", text: "X" } })
    assert.equal(missing.isError, true)
    assert.match(body(missing), /not in the latest screen/)
  })
})

test("computer_expect verifies one target by ref and reports unknown when structure cannot be read", async () => {
  await withServer(["TextEdit"], {}, async (client) => {
    policy.setTask("flow", "check the screen", "msg-expect-ref")
    await observe(client)
    const scoped = JSON.parse(body(await client.callTool({ name: "computer_expect", arguments: { ref: "e2", text: "Hello" } })))
    assert.equal(scoped.ok, true)
    assert.equal(scoped.status, "verified")
    assert.equal(scoped.ref, "e2")
    const outside = JSON.parse(body(await client.callTool({ name: "computer_expect", arguments: { ref: "e2", text: "OK" } })))
    assert.equal(outside.ok, false, "text outside the addressed element is not verified")
    assert.equal(outside.status, "failed")
    const unknownRef = JSON.parse(body(await client.callTool({ name: "computer_expect", arguments: { ref: "e99", text: "Hello" } })))
    assert.equal(unknownRef.ok, false)
    assert.equal(unknownRef.status, "unknown")
    assert.match(unknownRef.next, /computer_observe/)
    const noStructure = JSON.parse(body(await client.callTool({ name: "computer_expect", arguments: { table: [["IATA", "ICAO"]] } })))
    assert.equal(noStructure.ok, false)
    assert.equal(noStructure.status, "unknown")
    assert.match(noStructure.next, /computer_observe maxDepth|verify each cell/)
  })
})

test("action results report where focus is and warn when structured content is removed", async () => {
  await withServer(["TextEdit"], { FAKE_FIELD_VALUE: "x", FAKE_TABLE_REMOVES_ON_RETURN: "1" }, async (client) => {
    policy.setTask("flow", "edit the window", "msg-evidence")
    await observe(client)
    const removed = JSON.parse(body(await client.callTool({ name: "computer_key", arguments: { key: "return" } })))
    assert.equal(removed.focused.role, "AXTextField")
    assert.equal(removed.focused.editable, true)
    assert.match(removed.warning, /removed structured content/)
    assert.match(removed.warning, /AXTable/)
  })
})

test("finish_task accepts verified content when the app cannot report save state", async () => {
  setFinder({})
  await withServer(["Finder", "TextEdit"], { ...desktopEnv, FAKE_SAVED_UNKNOWN: "1" }, async (client) => {
    policy.setTask("flow", desktopRequest, "msg-saved-unknown")
    await showDesktop(client)
    const opened = await openTodo(client)
    const id = JSON.parse(body(opened)).window.windowId
    const done = await client.callTool({ name: "computer_finish_task", arguments: {
      windowId: id,
      document: { windowId: id, includes: ["Water the plants"] },
    } })
    assert.notEqual(done.isError, true, body(done))
    const receipt = JSON.parse(body(done))
    assert.equal(receipt.verified, true)
    assert.equal(receipt.document.saved, null)
  })
})

test("press reports ambiguous controls across roles and can target the menu bar", async () => {
  await withServer(["TextEdit"], { FAKE_MENUBAR: "1" }, async (client) => {
    policy.setTask("flow", "format a table in TextEdit", "msg-menu")
    await observe(client)
    const ambiguous = await client.callTool({ name: "computer_press", arguments: { name: "Format" } })
    assert.equal(ambiguous.isError, true)
    assert.match(body(ambiguous), /different roles \(AXMenuBarItem, AXButton\)|different roles \(AXButton, AXMenuBarItem\)/)
    const byRole = JSON.parse(body(await client.callTool({ name: "computer_press", arguments: { name: "Format", role: "AXMenuBarItem" } })))
    assert.equal(byRole.pressed.role, "AXMenuBarItem")
    assert.equal(byRole.pressed.ref, "m-format")
    const item = JSON.parse(body(await client.callTool({ name: "computer_press", arguments: { name: "Table", role: "AXMenuItem" } })))
    assert.equal(item.pressed.ref, "m-table")
    const button = JSON.parse(body(await client.callTool({ name: "computer_press", arguments: { name: "Format", index: 0 } })))
    assert.equal(button.pressed.role, "AXButton")
  })
})

test("finish_task reports per-check statuses and releases control on verified success", async () => {
  setFinder({})
  await withServer(["Finder", "TextEdit"], { ...desktopEnv, FAKE_DOC_TABLE: "1" }, async (client) => {
    policy.setTask("flow", desktopRequest, "msg-per-check")
    await showDesktop(client)
    const opened = await openTodo(client)
    const id = JSON.parse(body(opened)).window.windowId
    const done = await client.callTool({ name: "computer_finish_task", arguments: {
      windowId: id,
      document: { windowId: id, includes: ["IATA"], table: [["IATA", "ICAO"], ["SIN", "WSSS"]] },
    } })
    assert.notEqual(done.isError, true, body(done))
    const receipt = JSON.parse(body(done))
    assert.equal(receipt.verified, true)
    assert.equal(receipt.released, true)
    assert.deepEqual(receipt.document.checks, { text: "unknown", table: "verified", saved: "verified" })
    assert.equal(policy.taskStateFor("flow")?.released, true)
    const after = await client.callTool({ name: "computer_key", arguments: { key: "a" } })
    assert.equal(after.isError, true)
    assert.match(body(after), /released|No active computer-use session/)
  })
})

test("a failed finish_task keeps screen control held", async () => {
  setFinder({})
  await withServer(["Finder", "TextEdit"], desktopEnv, async (client) => {
    policy.setTask("flow", desktopRequest, "msg-failed-finish")
    await showDesktop(client)
    const opened = await openTodo(client)
    const id = JSON.parse(body(opened)).window.windowId
    const failed = await client.callTool({ name: "computer_finish_task", arguments: {
      windowId: id,
      document: { windowId: id, includes: ["Not in the document"] },
    } })
    assert.equal(failed.isError, true)
    const receipt = JSON.parse(body(failed))
    assert.equal(receipt.verified, false)
    assert.equal(receipt.released, false)
    assert.equal(receipt.document.checks.text, "failed")
    assert.equal(policy.taskStateFor("flow")?.released, undefined)
  })
})

test("list items: names visible and items closed unless named; sidebars and new items stay usable", async () => {
  const shield = await import("../../src/core/shield.ts")
  const nodes = [
    { ref: "s1", role: "AXStaticText", value: "Appearance" },
    { ref: "s", role: "AXRow", children: ["s1"] },
    { ref: "side", role: "AXOutline", children: ["s"] },
    { ref: "n1", role: "AXStaticText", value: "Groceries" },
    { ref: "n", role: "AXRow", children: ["n1"] },
    { ref: "e1", role: "AXStaticText", value: "" },
    { ref: "e", role: "AXRow", children: ["e1"] },
    { ref: "list", role: "AXTable", children: ["n", "e"] },
    { ref: "w", role: "AXWindow", children: ["side", "list"] },
  ]
  const view = () => new Map(shield.skeletonNodes(nodes).map((node) => [node.ref, node.value]))
  assert.equal(view().get("s1"), "Appearance", "sidebar names are visible")
  assert.equal(view().get("n1"), "Groceries", "item names are visible")
  assert.equal(view().get("e1"), "", "empty row stays empty")
  assert.equal(shield.isListItem("AXRow", ["AXTable", "AXWindow"]), true)
  assert.equal(shield.isListItem("AXRow", ["AXOutline", "AXWindow"]), false)
  assert.equal(shield.isListItem("AXCell", ["AXRow", "AXTable", "AXTextArea"]), false, "a table inside a document is content")
  // Targets are supplied explicitly, never guessed out of the task sentence.
  assert.equal(shield.mentionsTarget("TODO.txt", shield.taskScope("There's a TODO text file on the desktop.", ["TODO.txt"])), true)
  assert.equal(shield.mentionsTarget("black.svg", shield.taskScope("Resize the black SVG file on the desktop", ["black.svg"])), true)
  assert.equal(shield.mentionsTarget("Groceries", shield.taskScope("There's a TODO text file on the desktop.", ["TODO.txt"])), false)
})

test("server: an unnamed note cannot be clicked, by ref or by position; a named one can", async () => {
  const onRow = { found: true, pid: 102, role: "AXStaticText", value: "Groceries", ancestors: ["AXRow", "AXTable", "AXWindow", "AXApplication"] }
  await withServer(["Notes", "TextEdit"], { FAKE_POINT: JSON.stringify(onRow) }, async (client) => {
    policy.setTask("flow", "Create a 2x2 table in the Notes app", "msg-notes")
    await client.callTool({ name: "computer_observe", arguments: { pid: 102 } })
    const byRef = await client.callTool({ name: "computer_click_ref", arguments: { ref: "n4" } })
    assert.equal(byRef.isError, true)
    assert.match(body(byRef), /unnamed_list_item/)
    const byPoint = await client.callTool({ name: "computer_click_text", arguments: { query: "Groceries" } })
    assert.equal(byPoint.isError, true)
    assert.match(body(byPoint), /unnamed_list_item/)

    policy.setTask("flow", 'Open my "Groceries" note', "msg-named", ["Groceries"])
    await client.callTool({ name: "computer_observe", arguments: { pid: 102 } })
    const named = await client.callTool({ name: "computer_click_ref", arguments: { ref: "n4" } })
    assert.notEqual(named.isError, true, body(named))
  })
})

test("press by name, a list typed in one call, and launch returning the first screen", async () => {
  await withServer(["TextEdit", "Notes"], {}, async (client) => {
    policy.setTask("flow", "Create a table in Notes", "msg-fast")
    const launch = await client.callTool({ name: "computer_launch_app", arguments: { identifier: "TextEdit" } })
    assert.match(body(launch), /stateId: state-101/, body(launch))
    assert.match(body(launch), /\[AXButton\] OK/)

    const pressed = await client.callTool({ name: "computer_press", arguments: { name: "Send" } })
    assert.notEqual(pressed.isError, true, body(pressed))
    assert.equal(JSON.parse(body(pressed)).pressed.ref, "e5")

    const missing = await client.callTool({ name: "computer_press", arguments: { name: "Nothing like this" } })
    assert.equal(missing.isError, true)

    fs.writeFileSync(helperLog, "")
    const filled = await client.callTool({
      name: "computer_type",
      arguments: { texts: ["IATA", "ICAO", "SIN", "WSSS"], targetPID: 101 },
    })
    assert.notEqual(filled.isError, true, body(filled))
    const sent = fs.readFileSync(helperLog, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    assert.deepEqual(sent.filter((entry) => entry.method === "type_text").map((entry) => entry.params.text), ["IATA", "ICAO", "SIN", "WSSS"])
    assert.equal(sent.filter((entry) => entry.method === "press_key" && entry.params.key === "tab").length, 3)
    const status = JSON.parse(body(await client.callTool({ name: "computer_status", arguments: {} })))
    assert.equal(status.stepsUsed, 3, "launch + press + one call for all four values")
  })
})

test("all tools are listed by default; COMPUTER_USE_TOOLS=core keeps the main ones; IDs fill themselves", async () => {
  await withServer(["TextEdit"], {}, async (client) => {
    const names = (await client.listTools()).tools.map((tool) => tool.name)
    assert.ok(names.includes("computer_capture_window") && names.length > 40, `${names.length} tools`)
    policy.setTask("flow", "press OK in TextEdit", "msg-ids")
    const launched = await client.callTool({ name: "computer_launch_app", arguments: { appName: "TextEdit" } })
    assert.notEqual(launched.isError, true, body(launched))
    const look = await client.callTool({ name: "computer_observe", arguments: {} })
    assert.match(body(look), /stateId: state-101/, "observe without an app uses the last one")
    const press = await client.callTool({ name: "computer_ax_action", arguments: { ref: "e3", action: "press" } })
    assert.notEqual(press.isError, true, body(press))
    assert.match(body(press), /do not call computer_observe/)
    const noRef = await client.callTool({ name: "computer_click_ref", arguments: { ref: "" } })
    assert.match(body(noRef), /computer_press/)
  })
  await withServer(["TextEdit"], { COMPUTER_USE_TOOLS: "core" }, async (client) => {
    const names = (await client.listTools()).tools.map((tool) => tool.name)
    assert.ok(names.length <= 28 && !names.includes("computer_capture_window"), `${names.length} tools`)
    for (const name of ["computer_focus", ...(process.platform === "darwin" ? ["computer_window_action", "computer_list_windows", "computer_edit_text", "computer_finish_task"] : [])]) {
      assert.ok(names.includes(name), `${name} should be available in the core set`)
    }
  })
})

test("a screenshot comes by itself when controls have no name (colour swatches)", async () => {
  await withServer(["TextEdit"], { FAKE_SWATCHES: "1" }, async (client) => {
    const look = await observe(client)
    assert.equal(images(look), 1, body(look))
    assert.match(body(look), /4 controls have no name/)
  })
})

test("server: Return on a list opens the selected item only when the task names it", async () => {
  // Finder and Notes keep the focus on the list itself; the key acts on the selected row.
  const onList = JSON.stringify({ focused: true, pid: 102, role: "AXTable", ancestors: ["AXWindow", "AXApplication"] })
  await withServer(["Notes", "TextEdit"], { FAKE_FOCUSED: onList, FAKE_NOTES_SELECTED: "n4" }, async (client) => {
    policy.setTask("flow", "Add the items in my Groceries note to Reminders", "msg-list-named", ["Groceries"])
    await client.callTool({ name: "computer_observe", arguments: { pid: 102 } })
    const open = await client.callTool({ name: "computer_key", arguments: { key: "return" } })
    assert.notEqual(open.isError, true, body(open))

    policy.setTask("flow", "Create a 2x2 table in the Notes app", "msg-list-unnamed")
    const refused = await client.callTool({ name: "computer_key", arguments: { key: "return" } })
    assert.equal(refused.isError, true)
    assert.match(body(refused), /unnamed_list_item/)
    const arrow = await client.callTool({ name: "computer_key", arguments: { key: "down" } })
    assert.notEqual(arrow.isError, true, "arrow keys only move the selection")
  })
})

test("computer_find_text accepts `text` as well as `query`", async () => {
  await withServer(["TextEdit"], {}, async (client) => {
    policy.setTask("flow", "Create a note", "msg-find")
    const found = await client.callTool({ name: "computer_find_text", arguments: { text: "New Note" } })
    assert.notEqual(found.isError, true, body(found))
  })
})

test("Desktop TODO: select in Finder, verify and read in TextEdit, then save and verify in Reminders", async () => {
  setFinder({})
  await withServer(["Finder", "TextEdit", "Reminders"], desktopEnv, async (client) => {
    policy.setTask("flow", desktopRequest, "msg-open")
    await showDesktop(client)
    const finder = body(await client.callTool({ name: "computer_observe", arguments: { appName: "Finder" } }))
    assert.match(finder, /f-todo-name \[AXTextField\] TODO\.txt/)
    assert.match(finder, /f-private-name \[AXTextField\] Personal\.txt/)
    const stateId = /^stateId: (.+)$/m.exec(finder)?.[1]
    const unrelated = await client.callTool({ name: "computer_click_ref", arguments: { ref: "f-private", count: 2 } })
    assert.equal(unrelated.isError, true)
    assert.match(body(unrelated), /unnamed_list_item/)
    assert.doesNotMatch(body(unrelated), /Personal/)

    const open = await openTodo(client)
    assert.notEqual(open.isError, true, body(open))
    const receipt = JSON.parse(body(open))
    assert.deepEqual(receipt.openSent, { name: "TODO.txt" })
    assert.equal(receipt.screen, undefined, "a posted key is not an observation of the opened document")
    const inputs = nativeCalls().filter(({ method, params }) =>
      method === "click_ref" || method === "ax_action" || method === "selected_items" || (method === "press_key" && params.key === "cmd+o"))
    assert.deepEqual(inputs.map(({ method }) => method), ["selected_items", "ax_action", "selected_items", "press_key"])
    assert.deepEqual(inputs[1].params, { stateId, ref: "f-todo", action: "select_finder_row" })
    assert.deepEqual(inputs[3].params.expectedItem, { stateId, ref: "f-todo", name: "TODO.txt" }, "dispatch rechecks both the observed ref and filename")
    assert.deepEqual(nativeCalls().filter(({ event }) => event === "open_dispatched").map(({ name }) => name), ["TODO.txt"])

    const document = await client.callTool({ name: "computer_observe", arguments: { appName: "TextEdit" } })
    assert.notEqual(document.isError, true, body(document))
    assert.match(body(document), /\[AXWindow\] TODO\.txt/)
    assert.match(body(document), /d-body \[AXTextArea\] Water the plants/)
    const read = await client.callTool({ name: "computer_read_text", arguments: { ref: "d-body" } })
    assert.notEqual(read.isError, true, body(read))
    const items = JSON.parse(body(read)).text.trim().split("\n")
    assert.deepEqual(items, ["Water the plants", "Return library books"])

    const reminders = await client.callTool({ name: "computer_launch_app", arguments: { identifier: "Reminders" } })
    assert.notEqual(reminders.isError, true, body(reminders))
    for (const item of items) {
      const add = await client.callTool({ name: "computer_press", arguments: { name: "New Reminder" } })
      assert.notEqual(add.isError, true, body(add))
      const saved = await client.callTool({ name: "computer_type", arguments: { text: item, submit: true } })
      assert.notEqual(saved.isError, true, body(saved))
      assert.ok(JSON.parse(body(saved)).screen.added.some((line: string) => line.includes(item)), body(saved))
    }
    const list = await client.callTool({ name: "computer_observe", arguments: { appName: "Reminders" } })
    assert.notEqual(list.isError, true, body(list))
    assert.doesNotMatch(body(list), /r-draft/)
    for (const item of items) {
      const verified = await client.callTool({ name: "computer_expect", arguments: { text: item } })
      assert.equal(JSON.parse(body(verified)).ok, true, body(verified))
    }
  })
})

test("named Open can resolve a Finder row omitted from a small observation and ignores other windows", async () => {
  setFinder({ otherWindow: true })
  await withServer(["Finder", "TextEdit"], desktopEnv, async (client) => {
    policy.setTask("flow", desktopRequest, "msg-small-view")
    await showDesktop(client)
    const small = await client.callTool({ name: "computer_observe", arguments: { appName: "Finder", maxNodes: 25 } })
    assert.notEqual(small.isError, true, body(small))
    assert.doesNotMatch(body(small), /TODO\.txt/)
    const open = await openTodo(client)
    assert.notEqual(open.isError, true, body(open))
    assert.deepEqual(nativeCalls().filter(({ event }) => event === "open_dispatched").map(({ name }) => name), ["TODO.txt"])
  })
})

test("named Open reports the actual selection failure and waits for a change before retrying", async () => {
  setFinder({ selection: ["f-todo", "f-private"] })
  await withServer(["Finder", "TextEdit"], desktopEnv, async (client) => {
    policy.setTask("flow", desktopRequest, "msg-selection")
    await showDesktop(client)

    for (const [selection, reason] of [
      [["f-todo", "f-private"], "selection_ambiguous"],
      [["f-private"], "selection_changed"],
      [null, "selection_unverified"],
    ] as const) {
      setFinder({ selection: selection ? [...selection] : null })
      const refused = await openTodo(client)
      assert.equal(refused.isError, true)
      assert.match(body(refused), new RegExp(`${reason}:`))
      assert.doesNotMatch(body(refused), /Personal|does not name/)
      assert.equal(policy.taskStateFor("flow")?.awaitingItem, undefined)
      const selections = nativeCalls().filter(({ method, params }) => method === "ax_action" && params.action === "select_finder_row").length
      const unchanged = await openTodo(client)
      assert.match(body(unchanged), new RegExp(`${reason}: The screen and selection are unchanged`))
      assert.equal(nativeCalls().filter(({ method, params }) => method === "ax_action" && params.action === "select_finder_row").length, selections)
    }
    assert.ok(!nativeCalls().some(({ method, params }) => method === "press_key" && params.key === "cmd+o"))

    setFinder({ selection: ["f-todo"] })
    const selected = await openTodo(client)
    assert.notEqual(selected.isError, true, body(selected))
    assert.deepEqual(nativeCalls().filter(({ event }) => event === "open_dispatched").map(({ name }) => name), ["TODO.txt"])
  })
})

test("native Open rechecks selection at dispatch and an unchanged retry never reaches the key", async () => {
  setFinder({ selection: ["f-todo"], selectionAtOpen: ["f-private"] })
  await withServer(["Finder", "TextEdit"], desktopEnv, async (client) => {
    policy.setTask("flow", desktopRequest, "msg-native-selection")
    const firstState = await showDesktop(client)
    const refused = await openTodo(client)
    assert.equal(refused.isError, true)
    assert.match(body(refused), /selection_changed: Finder's live selection did not match at dispatch/)
    assert.ok(!nativeCalls().some(({ method }) => method === "click_ref" || method === "ax_action"), "don't reselect the already selected file")

    const observed = await client.callTool({ name: "computer_observe", arguments: { appName: "Finder" } })
    assert.notEqual(observed.isError, true, body(observed))
    assert.doesNotMatch(body(observed), new RegExp(firstState), "an observation gets a new state ID")
    const unchanged = await openTodo(client)
    assert.match(body(unchanged), /selection_changed: The screen and selection are unchanged/)
    assert.equal(nativeCalls().filter(({ method, params }) => method === "press_key" && params.key === "cmd+o").length, 1)

    setFinder({ selection: ["f-todo"], selectionAtOpen: ["f-todo", "f-private"], viewLabel: "Column view" })
    const multiple = await openTodo(client)
    assert.equal(multiple.isError, true)
    assert.match(body(multiple), /selection_ambiguous: Finder's live selection did not match at dispatch/)

    setFinder({ selection: ["f-todo"], selectionAtOpen: null, viewLabel: "Icon view" })
    const unverified = await openTodo(client)
    assert.equal(unverified.isError, true)
    assert.match(body(unverified), /selection_unverified: Finder's live selection did not match at dispatch/)
    assert.deepEqual(nativeCalls().filter(({ event }) => event === "open_dispatched"), [])
    assert.equal(nativeCalls().filter(({ method, params }) => method === "press_key" && params.key === "cmd+o").length, 3)
  })
})

test("a filename reply narrows an ambiguous Finder match while preserving the original task and budget", async () => {
  setFinder({ duplicate: true })
  const { updateTaskFromMessages } = await import("../../src/plugin/intent.ts")
  await withServer(["Finder", "TextEdit"], desktopEnv, async (client) => {
    const first = { role: "user", id: "msg-ambiguous", content: desktopRequest }
    updateTaskFromMessages("flow", [first])
    await showDesktop(client)
    const ambiguous = await openTodo(client)
    assert.equal(ambiguous.isError, true)
    assert.match(body(ambiguous), /ambiguous_item:/)
    assert.ok(!nativeCalls().some(({ method }) => method === "click_ref" || method === "ax_action" || method === "selected_items"))
    const before = policy.taskStateFor("flow")
    assert.equal(before?.awaitingItem, true)

    policy.markTaskReleased("flow")
    assert.equal(updateTaskFromMessages("flow", [first, { role: "user", id: "msg-clarify", content: "TODO.txt" }]), desktopRequest)
    const after = policy.taskStateFor("flow")
    assert.equal(after?.released, false)
    assert.equal(after?.at, before?.at, "an item clarification does not start a fresh budget")
    assert.deepEqual(after?.clarifiedTargets, ["todo.txt"])
    const wrongExtension = await client.callTool({ name: "computer_press", arguments: { name: "TODO.md", open: true } })
    assert.match(body(wrongExtension), /unnamed_list_item/)

    const selected = await openTodo(client)
    assert.notEqual(selected.isError, true, body(selected))
    assert.deepEqual(nativeCalls().filter(({ event }) => event === "open_dispatched").map(({ name }) => name), ["TODO.txt"])
  })
})
