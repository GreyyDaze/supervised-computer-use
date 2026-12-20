// Structural-by-default observation: the rules (pure) and the real MCP server with a fake Notes
// app that holds a planted key and private text.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-shield-data-"))
const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-shield-lock-"))
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = dataDir
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = lockDir
const shield = await import("../../src/core/shield.ts")
const { safeScreenshotText, screenshotTextMode } = await import("../../src/core/screenshot-text.ts")
const policy = await import("../../src/policy/index.ts")

const KEY = "sk-proj-Abc123XyZ987secretKEYvalue00"
const PRIVATE = "dentist"

// ---------------------------------------------------------------------------
// Secret patterns
// ---------------------------------------------------------------------------

test("secret patterns: known keys, cards, labelled values, phrases are hidden", () => {
  const samples = [
    KEY,
    "ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8",
    "AKIAIOSFODNN7EXAMPLE",
    "xoxb-1234567890-abcdefghij",
    "AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dBjftJeZ4CVPmB92K27uhbUJU1p1r",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----",
    "4111 1111 1111 1111",
    "Q7mZp2Lk9XvB4nR8sT1wYc6HdF3gJ5aE",
  ]
  for (const sample of samples) {
    const masked = shield.maskSecrets(`note: ${sample} end`)
    assert.ok(!masked.includes(sample), `not hidden: ${sample}`)
    assert.ok(masked.includes(shield.SECRET), sample)
  }
  assert.equal(shield.maskSecrets("password: hunter2"), `password: ${shield.SECRET}`)
  assert.equal(shield.maskSecrets("my pin is 4821"), `my pin is ${shield.SECRET}`)
  const phrase = "seed: abandon ability able about above absent absorb abstract absurd abuse access accident"
  assert.ok(!shield.maskSecrets(phrase).includes("abandon ability"))
})

test("secret patterns: ids, hashes, paths and ordinary words stay", () => {
  const keep = [
    "4A904B5F-DF12-4D1A-B825-7F71431C3745",
    "3ec75ad2-ddd6-4472-a3ce-b3e063951ba3",
    "204bcc9db82218e71add746fac6bb7a636e609ea",
    "/Users/someone/Library/Application Support/supervised-computer-use",
    "Appearance",
    "Password fields are never read.",
    "targetPID 59604",
    "2026-12-01T11:54:02.000Z",
  ]
  for (const sample of keep) assert.equal(shield.maskSecrets(sample), sample)
  // Identifiers in id fields stay; a real key there is still hidden.
  const ids = JSON.stringify({ sessionID: "ses_dce8d9219ffeY7cSvK9VAEm5FV", stateId: "Q7mZp2Lk9XvB4nR8sT1wYc6HdF3gJ5aE" })
  assert.equal(shield.maskSecrets(ids), ids)
  assert.ok(!shield.maskSecrets(JSON.stringify({ sessionID: KEY })).includes(KEY))
  // Masking a JSON line keeps it valid JSON.
  const line = JSON.stringify({ label: "password: hunter2", key: KEY, x: 1 })
  const parsed = JSON.parse(shield.maskSecrets(line))
  assert.equal(parsed.x, 1)
  assert.ok(!JSON.stringify(parsed).includes("hunter2"))
})

test("screenshots mask secrets split over OCR boxes and hide text in OCR metadata", () => {
  assert.equal(screenshotTextMode("invalid"), "none")
  assert.deepEqual(safeScreenshotText([
    { id: 0, variants: ["Quarterly review"] },
    { id: 1, variants: ["Passw0rd:", "Password:"], revealable: false },
    { id: 2, variants: ["example-value"] },
  ]), [])
  assert.deepEqual(shield.shieldOcr({ text: [KEY], boxes: [{ text: KEY, x: 1 }] }), {
    text: [shield.HIDDEN], boxes: [{ text: shield.HIDDEN, x: 1 }], lines: 1,
  })
})

// ---------------------------------------------------------------------------
// Task scope
// ---------------------------------------------------------------------------

test("task scope: verbs pick the kind; targets come only from the explicit list", () => {
  assert.equal(shield.taskScope('In "System Settings > Appearance", set accent color to red.').kind, "create")
  assert.equal(shield.taskScope("Create a 2x2 table in the Notes app and fill with contents").kind, "create")
  assert.deepEqual(shield.taskScope('Summarize my "Groceries" note', ["Groceries"]), { kind: "read", targets: ["groceries"] })
  assert.deepEqual(shield.taskScope("Open my shopping note and add milk", ["shopping"]), { kind: "open", targets: ["shopping"] })
  assert.deepEqual(shield.taskScope("Read the note named Trip plan and tell me the dates", ["Trip plan"]).targets, ["trip plan"])
assert.deepEqual(shield.taskScope('Summarize my "Groceries" note'), { kind: "read", targets: ["groceries"] }, "the name the user quoted is taken from their own words")
  assert.deepEqual(shield.taskScope("Summarize my notes"), { kind: "read", targets: [] }, "no item named, none allowed")
  assert.equal(shield.taskScope("handle my notes").kind, "none")
  assert.equal(shield.taskScope(undefined).kind, "none")
})

// ---------------------------------------------------------------------------
// Skeleton
// ---------------------------------------------------------------------------

const notes = (selected?: string) => [
  { ref: "a", role: "AXStaticText", value: "Groceries" },
  { ref: "b", role: "AXStaticText", value: "milk, eggs, dentist at 5" },
  { ref: "r1", role: "AXRow", children: ["a", "b"], ...(selected === "r1" ? { selected: true } : {}) },
  { ref: "c", role: "AXStaticText", value: "Server keys" },
  { ref: "d", role: "AXStaticText", value: KEY },
  { ref: "r2", role: "AXRow", children: ["c", "d"] },
  { ref: "list", role: "AXTable", children: ["r1", "r2"] },
  { ref: "btn", role: "AXButton", title: "New Note" },
  { ref: "pin", role: "AXCheckBox", title: "Pin", value: "1" },
  { ref: "field", role: "AXTextField", title: "Search", value: "dentist" },
  { ref: "odd", role: "AXFancyWidget", title: "dentist secrets" },
  { ref: "link", role: "AXLink", title: "my bank login" },
  { ref: "web", role: "AXWebArea", children: ["link"] },
  { ref: "body", role: "AXTextArea", value: `Groceries\nmilk, eggs, dentist at 5\napi key: ${KEY}` },
  { ref: "win", role: "AXWindow", title: "Notes", children: ["btn", "list", "pin", "field", "odd", "web", "body"] },
]

test("skeleton: controls keep their names; people's text becomes [text]; unknown roles fail closed", () => {
  const view = new Map(shield.skeletonNodes(notes(), shield.taskScope("Create a note")).map((node) => [node.ref, node]))
  assert.equal(view.get("btn")?.title, "New Note")
  assert.equal(view.get("pin")?.value, "1")
  assert.equal(view.get("a")?.value, shield.HIDDEN, "an item's name in the user's list is hidden when the task does not name it")
  assert.equal(view.get("b")?.value, shield.HIDDEN, "a row's preview is hidden")
  assert.equal(view.get("c")?.value, shield.HIDDEN)
  assert.equal(view.get("d")?.value, shield.HIDDEN)
  assert.equal(view.get("field")?.title, "Search")
  assert.equal(view.get("field")?.value, shield.HIDDEN)
  assert.equal(view.get("body")?.value, shield.HIDDEN)
  assert.equal(view.get("link")?.title, shield.HIDDEN, "text inside a web page is content")
  assert.equal(view.get("odd")?.title, shield.HIDDEN, "unknown role: text hidden")
  const all = JSON.stringify([...view.values()])
  assert.ok(!all.includes(KEY) && !all.includes(PRIVATE))
})

test("skeleton: a text field shows back only the text the agent typed itself", () => {
  const nodes = [
    { ref: "mine", role: "AXTextField", value: "Submit weekly report" },
    { ref: "theirs", role: "AXTextField", value: "dentist" },
    { ref: "secret", role: "AXTextField", subrole: "AXSecureTextField", value: "hunter2" },
    { ref: "win", role: "AXWindow", children: ["mine", "theirs", "secret"] },
  ]
  const typed = (text: string) => text === "Submit weekly report" || text === "hunter2"
  const view = new Map(shield.skeletonNodes(nodes, shield.taskScope("Add items to Reminders"), typed).map((node) => [node.ref, node]))
  assert.equal(view.get("mine")?.value, "Submit weekly report", "the agent's own text can be checked")
  assert.equal(view.get("theirs")?.value, shield.HIDDEN, "someone else's text stays hidden")
  assert.equal(view.get("secret")?.value, shield.HIDDEN, "a secure field is never shown, even if the agent typed it")
})

test("skeleton: frontmost text mode shows the focused window's text, still masks secrets and secure fields", () => {
  const nodes = [
    { ref: "body", role: "AXTextArea", value: `Groceries\napi key: ${KEY}` },
    { ref: "field", role: "AXTextField", value: "dentist" },
    { ref: "secret", role: "AXTextField", subrole: "AXSecureTextField", value: "hunter2" },
    { ref: "win", role: "AXWindow", children: ["body", "field", "secret"] },
    { ref: "other", role: "AXTextArea", value: "Another window's text" },
    { ref: "win2", role: "AXWindow", children: ["other"] },
  ]
  const scope = shield.taskScope("Create a note")
  const view = new Map(
    shield.skeletonNodes(nodes, scope, undefined, { textMode: "frontmost", focusedRoot: "win" }).map((node) => [node.ref, node]),
  )
  assert.equal(view.get("field")?.value, "dentist", "the focused window's text is shown")
  assert.notEqual(view.get("body")?.value, shield.HIDDEN)
  assert.ok(!String(view.get("body")?.value).includes(KEY), "secrets are still masked")
  assert.equal(view.get("secret")?.value, shield.HIDDEN, "secure fields stay hidden")
  assert.equal(view.get("other")?.value, shield.HIDDEN, "other windows stay hidden")
  // The default mode is unchanged.
  const strict = new Map(shield.skeletonNodes(nodes, scope).map((node) => [node.ref, node]))
  assert.equal(strict.get("field")?.value, shield.HIDDEN)
})

test("observation summary counts items and controls without any text", () => {
  const nodes = notes()
  const view = shield.skeletonNodes(nodes, shield.taskScope("Create a note"))
  const summary = shield.observationSummary(nodes, view)
  assert.match(summary, /^\d+ list item\(s\), \d+ element\(s\)$/)
  assert.equal(summary.split(" ")[0], "2", "the two notes rows are counted")
  assert.ok(!summary.includes(PRIVATE) && !summary.includes(KEY))
})

test("skeleton: a matching note title is visible, but the preview stays hidden", () => {
  const view = shield.skeletonNodes(notes(), shield.taskScope('Read the "Groceries" note about the dentist'))
  assert.equal(view.find((node) => node.ref === "a")?.value, "Groceries")
  assert.equal(view.find((node) => node.ref === "b")?.value, shield.HIDDEN)
})

test("reads: only when the task asks to read or names the item, and only on that item once it is open", () => {
  const read = shield.taskScope('Summarize my "Groceries" note', ["Groceries"])
  assert.equal(shield.readAllowed(notes("r1"), "body", shield.taskScope("Create a note")).ok, false)
  assert.equal(shield.readAllowed(notes("r1"), "body", shield.taskScope("Summarize my note")).ok, false)
  assert.equal(shield.readAllowed(notes(), "body", shield.taskScope('Summarize my "Trip" note', ["Trip"])).ok, false)
  assert.equal(shield.readAllowed(notes("r1"), "body", read).ok, true)
  // Any verb: a task that names the item may read it ("add the items in the Groceries list").
  assert.equal(shield.readAllowed(notes("r1"), "body", shield.taskScope("Add the items in my Groceries note to Reminders", ["Groceries"])).ok, true)
  assert.equal(shield.readAllowed(notes(), "body", shield.taskScope("Add the items in my Trip note to Reminders", ["Trip"])).ok, false)
  assert.equal(shield.inputAllowed(notes(), shield.taskScope('Open "Trip" and add a line', ["Trip"])).ok, false)
  assert.equal(shield.inputAllowed(notes("r1"), shield.taskScope('Open "Groceries" and add milk', ["Groceries"])).ok, true)
  assert.equal(shield.inputAllowed(notes(), shield.taskScope("Create a note")).ok, true)
})

test("reads: editing a named file allows reading it once open, other text stays hidden", () => {
  const scope = shield.taskScope("Resize the black SVG file on the desktop to 200x200, then preview it.")
  assert.deepEqual(scope.targets, ["black"], "the file the user named is in scope")
  const source = [
    { ref: "body", role: "AXTextArea", value: '<svg width="100" height="100"></svg>' },
    { ref: "win", role: "AXWindow", title: "black.svg", children: ["body"] },
  ]
  assert.equal(shield.readAllowed(source, "body", scope).ok, true, "editing needs the source text")
  const other = [
    { ref: "body", role: "AXTextArea", value: '<svg width="100"></svg>' },
    { ref: "win", role: "AXWindow", title: "Personal.svg", children: ["body"] },
  ]
  assert.equal(shield.readAllowed(other, "body", scope).ok, false)
  assert.equal(shield.readAllowed(source, "body", shield.taskScope("Create a note")).ok, false)
})

// ---------------------------------------------------------------------------
// The real server
// ---------------------------------------------------------------------------

type Result = Awaited<ReturnType<Client["callTool"]>>
const all = (result: Result) => (result.content as Array<{ text?: string }>).map((block) => block.text ?? "").join("\n")
const body = (result: Result) => (result.content as Array<{ text?: string }>)[0]?.text ?? ""

async function withServer(
  task: string,
  env: Record<string, string>,
  run: (client: Client) => Promise<void>,
  targets: string[] = [],
) {
  const client = new Client({ name: "shield-test", version: "1.0.0" })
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
        COMPUTER_USE_HIDE_OTHERS: "0",
        ...env,
      },
    }),
  )
  policy.grantAccess({ sessionID: "shield", apps: ["Notes", "TextEdit"], approvedVia: "test_prompt", task, targets })
  try {
    await run(client)
  } finally {
    await client.close()
    policy.revokeSession("shield")
  }
}

const call = (client: Client, name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args })

test("server: a create task sees no key and no private text anywhere", async () => {
  await withServer("Create a 2x2 table in the Notes app", {}, async (client) => {
    const outputs = [
      await call(client, "computer_observe", { pid: 102 }),
      await call(client, "computer_ocr", { frameId: "frame-1" }),
      await call(client, "computer_find_text", { frameId: "frame-1", query: "dent" }),
      await call(client, "computer_clipboard_read"),
      await call(client, "computer_list_windows"),
      await call(client, "computer_batch", { steps: [{ method: "get_app_state", params: { pid: 102 } }, { method: "ocr", params: { frameId: "frame-1" } }] }),
      await call(client, "computer_expect", { stateId: "state-102", text: PRIVATE }),
      await call(client, "computer_read_text", { stateId: "state-102", ref: "n6" }),
    ]
    for (const output of outputs) {
      const seen = all(output)
      assert.ok(!seen.includes(KEY), `key leaked: ${seen.slice(0, 300)}`)
      assert.ok(!/dentist at|dentist secrets|eggs/.test(seen), `private text leaked: ${seen.slice(0, 300)}`)
    }
    assert.match(all(outputs[0]), /New Note/, "control names stay visible")
    assert.match(all(outputs[6]), /"ok": false/, "hidden text is no oracle")
    assert.equal(outputs[7].isError, true, "a create task reads nothing")
  })
  const files = ["core-audit.jsonl", "tasks.json"].map((file) => path.join(dataDir, file)).filter(fs.existsSync)
  for (const file of files) assert.ok(!fs.readFileSync(file, "utf8").includes(KEY), `${file} holds the key`)
})

test("server: text the agent typed itself can be checked", async () => {
  await withServer("Create a 2x2 table in the Notes app", {}, async (client) => {
    await call(client, "computer_observe", { pid: 102 })
    const before = await call(client, "computer_expect", { stateId: "state-102", text: "WSSS" })
    assert.match(body(before), /"ok": false/)
    await call(client, "computer_type", { text: "WSSS" })
    const after = await call(client, "computer_expect", { stateId: "state-102", text: "WSSS" })
    assert.match(body(after), /"ok": true/)
  })
})

test("server: a read task reads only the named, open note; capped, paged, key hidden", async () => {
  await withServer('Summarize my "Groceries" note', { FAKE_NOTES_SELECTED: "n4" }, async (client) => {
    await call(client, "computer_observe", { pid: 102 })
    const first = await call(client, "computer_read_text", { stateId: "state-102", ref: "n6" })
    assert.notEqual(first.isError, true, body(first))
    const page = JSON.parse(body(first))
    assert.match(page.text, /dentist at 5/)
    assert.ok(!page.text.includes(KEY))
    assert.equal(page.text.length <= 2000 + 40, true)
    assert.equal(page.nextOffset, 2000)
  }, ["Groceries"])
  await withServer('Summarize my "Groceries" note', { FAKE_NOTES_SELECTED: "n5" }, async (client) => {
    await call(client, "computer_observe", { pid: 102 })
    const other = await call(client, "computer_read_text", { stateId: "state-102", ref: "n6" })
    assert.equal(other.isError, true, "another note is open: nothing is read")
    assert.match(body(other), /Open "groceries" first/)
  }, ["Groceries"])
})

test("server: an open task types only into the named item, or its name to search", async () => {
  await withServer('Open my "Groceries" note and add milk', { FAKE_NOTES_SELECTED: "n5" }, async (client) => {
    await call(client, "computer_observe", { pid: 102 })
    const wrong = await call(client, "computer_type", { text: "milk" })
    assert.equal(wrong.isError, true)
    assert.match(body(wrong), /Open it first/)
    const search = await call(client, "computer_type", { text: "Groceries" })
    assert.notEqual(search.isError, true, body(search))
  }, ["Groceries"])
  await withServer('Open my "Groceries" note and add milk', { FAKE_NOTES_SELECTED: "n4" }, async (client) => {
    await call(client, "computer_observe", { pid: 102 })
    const right = await call(client, "computer_type", { text: "milk" })
    assert.notEqual(right.isError, true, body(right))
  }, ["Groceries"])
})

test("targets: only names the request contains are accepted (extensions ignored)", async () => {
  const { namedInRequest } = await import("../../src/plugin/tools.ts")
  const request = "There's a TODO text file on the desktop listing some items."
  assert.equal(namedInRequest("TODO", request), true)
  assert.equal(namedInRequest("TODO.txt", request), true)
  assert.equal(namedInRequest(".env", request), false)
  assert.equal(namedInRequest("Passwords.txt", request), false)
  for (const generic of ["e", "file", "text file", "desktop", "to", "items"]) assert.equal(namedInRequest(generic, request), false, generic)
})
