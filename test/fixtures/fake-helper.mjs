#!/usr/bin/env node
// Fake native helper for session-lifecycle tests. Speaks the same newline-JSON
// protocol as the Swift helper. Typing the text "PRESS_ESC" simulates the user
// pressing Esc: it emits the same unsolicited {"event":"user_stop"} line the
// real helper's event tap emits, and blocks input until `resume`.
import fs from "node:fs"
import readline from "node:readline"

const log = process.env.FAKE_HELPER_LOG
const record = (entry) => log && fs.appendFileSync(log, `${JSON.stringify(entry)}\n`)

const apps = [
  { pid: 101, name: "TextEdit", bundleId: "com.apple.TextEdit" },
  { pid: 102, name: "Notes", bundleId: "com.apple.Notes" },
  { pid: 103, name: "Terminal", bundleId: "com.apple.Terminal" },
]
// FAKE_SETTINGS_TITLE set: System Settings is running, in front, showing that page ("" = unreadable).
const settingsTitle = process.env.FAKE_SETTINGS_TITLE
if (settingsTitle !== undefined) apps.unshift({ pid: 104, name: "System Settings", bundleId: "com.apple.systempreferences" })
// Safety gate facts. FAKE_FOCUSED / FAKE_POINT / FAKE_MENU: JSON of what the helper would report.
const json = (name, fallback) => (process.env[name] ? JSON.parse(process.env[name]) : fallback)
const focused = json("FAKE_FOCUSED", { focused: true, pid: 101, role: "AXTextArea", ancestors: ["AXScrollArea", "AXWindow", "AXApplication"] })
const pointed = json("FAKE_POINT", { found: true, pid: 101, role: "AXButton", title: "OK", ancestors: ["AXWindow", "AXApplication"] })
const menu = json("FAKE_MENU", { menuBar: true, hasUndo: true })
let armed = false
let stopped = false
const status = () => ({ available: true, armed, stopped })
const out = (object) => process.stdout.write(`${JSON.stringify(object)}\n`)

// A fake Notes window with a planted secret and private text (shield tests).
const SECRET_KEY = "sk-proj-Abc123XyZ987secretKEYvalue00"
const notesSelected = process.env.FAKE_NOTES_SELECTED
// The editor shows the selected note: "Server keys" when n5 is selected, else "Groceries".
const notesBody =
  notesSelected === "n5"
    ? `Server keys\nprod: ${SECRET_KEY}\ndentist at 5`
    : `Groceries\nmilk, eggs, dentist at 5\napi key: ${SECRET_KEY}\nWSSS`
const notesNodes = () => [
  { ref: "n4a", role: "AXStaticText", value: "Groceries" },
  { ref: "n4b", role: "AXStaticText", value: "milk, eggs, dentist at 5" },
  { ref: "n4", role: "AXRow", children: ["n4a", "n4b"], ...(notesSelected === "n4" ? { selected: true } : {}) },
  { ref: "n5a", role: "AXStaticText", value: "Server keys" },
  { ref: "n5b", role: "AXStaticText", value: SECRET_KEY },
  { ref: "n5", role: "AXRow", children: ["n5a", "n5b"], ...(notesSelected === "n5" ? { selected: true } : {}) },
  { ref: "n3", role: "AXTable", children: ["n4", "n5"] },
  { ref: "n2", role: "AXButton", title: "New Note" },
  { ref: "n7", role: "AXCheckBox", title: "Pin", value: "1" },
  { ref: "n8", role: "AXFancyWidget", title: "dentist secrets" },
  { ref: "n6", role: "AXTextArea", value: notesBody },
  { ref: "n1", role: "AXWindow", title: "Notes", children: ["n2", "n3", "n7", "n8", "n6"] },
]
const ocrLines = ["New Note", "Groceries", SECRET_KEY, "dentist at 5"]
// FAKE_RETURN_ADDS=1: each Return adds a row to TextEdit, like a list app saving an item.
const addedRows = []

const handlers = {
  list_apps: () => ({ apps }),
  frontmost_app: () => apps[0],
  window_title: (params) => ({ title: params.pid === 104 && settingsTitle ? settingsTitle : null }),
  host_app: () => ({ found: true, viaParent: true, apps: [{ pid: 103, name: "Terminal", bundleId: "com.apple.Terminal" }], excludedFromScreenshots: true }),
  stop_status: status,
  set_stop_armed: (params) => ((armed = params.armed === true), status()),
  resume: () => ((stopped = false), status()),
  hide_apps: (params) => ({ hidden: params.pids ?? [] }),
  unhide_apps: (params) => ({ unhidden: params.pids ?? [] }),
  // A tiny TextEdit window: text (no press action), a working button, a button whose press fails.
  focused_element: () => focused,
  element_at_point: () => pointed,
  menu_info: () => menu,
  record_status: () => ({ recording: false }),
  capture_display: () => ({ screenshot: "", frame: { frameId: "frame-1", width: 100, height: 100 } }),
  click: () => ({ ok: true }),
  press_key: (params) => {
    if (process.env.FAKE_RETURN_ADDS && params.key === "return") {
      addedRows.push({ ref: `r${addedRows.length + 1}`, role: "AXButton", title: `Item ${addedRows.length + 1}` })
    }
    return { ok: true, key: params.key }
  },
  get_app_state: (params) => params.pid === 102 ? { stateId: "state-102", roots: ["n1"], nodes: notesNodes() } : ({
    ...(params.includeScreenshot ? { screenshot: "iVBORw0KGgo=", frame: { frameId: "frame-2", width: 10, height: 10 } } : {}),
    stateId: `state-${params.pid}`,
    roots: params.pid === 101 ? ["e1"] : [],
    nodes:
      params.pid === 101
        ? [
            { ref: "e2", role: "AXStaticText", value: "Hello" },
            { ref: "e3", role: "AXButton", title: "OK" },
            { ref: "e4", role: "AXButton", title: "Broken" },
            { ref: "e5", role: "AXButton", title: "Send" },
            { ref: "e7", role: "AXLink", title: "Click here" },
            { ref: "e6", role: "AXWebArea", children: ["e7"] },
            { ref: "e8", role: "AXButton", title: "Buy Now" },
            ...addedRows,
            // FAKE_SWATCHES=1: colour swatches with no name, told apart only by sight.
            ...(process.env.FAKE_SWATCHES ? ["s1", "s2", "s3", "s4"].map((ref) => ({ ref, role: "AXButton" })) : []),
            { ref: "e1", role: "AXWindow", title: "Untitled", children: ["e2", "e3", "e4", "e5", "e6", "e8", ...addedRows.map((row) => row.ref), ...(process.env.FAKE_SWATCHES ? ["s1", "s2", "s3", "s4"] : [])] },
          ]
        : [],
  }),
  ax_action: (params) => {
    if (params.ref === "e4") throw new Error("AX press failed on e4.")
    return { ok: true, ref: params.ref }
  },
  click_ref: (params) => ({ clicked: true, ref: params.ref }),
  ocr: () => ({ text: ocrLines }),
  find_text: (params) => ({
    matches: ocrLines
      .filter((line) => line.toLowerCase().includes(String(params.query).toLowerCase()))
      .map((line) => ({ text: line, x: 10, y: 10, width: 5, height: 5, confidence: 1, frameId: params.frameId })),
  }),
  clipboard_read: () => ({ text: `password: ${SECRET_KEY}`, length: 46 }),
  element_text: (params) => ({ ref: params.ref, text: `${notesBody}\n${"lorem ".repeat(500)}`.slice(0, params.maxChars ?? 20000) }),
  list_windows: () => ({
    windows: [
      { windowId: 1, pid: 101, owner: "TextEdit", title: "Untitled" },
      { windowId: 2, pid: 102, owner: "Notes", title: `Server keys ${SECRET_KEY}` },
    ],
  }),
  launch_app: (params) => ({ launched: params.identifier }),
  type_text: (params) => {
    if (stopped) throw Object.assign(new Error("stopped_by_user"), { code: "permission_missing" })
    if (params.text === "PRESS_ESC" && armed) {
      stopped = true
      armed = false
      out({ event: "user_stop", key: "escape", at: new Date().toISOString() })
    }
    return { ok: true, length: String(params.text ?? "").length }
  },
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return
  const request = JSON.parse(line)
  record({ method: request.method, params: request.params ?? {} })
  try {
    const handler = handlers[request.method]
    if (!handler) throw Object.assign(new Error(`Unknown method ${request.method}`), { code: "bad_request" })
    out({ id: request.id, ok: true, result: handler(request.params ?? {}) })
  } catch (error) {
    out({ id: request.id, ok: false, error: { code: error.code ?? "failed", message: error.message } })
  }
})
