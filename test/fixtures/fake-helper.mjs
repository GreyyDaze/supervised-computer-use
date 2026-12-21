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
const desktopTodo = process.env.FAKE_DESKTOP_TODO === "1"
const finder = { pid: 105, name: "Finder", bundleId: "com.apple.finder" }
const reminders = { pid: 106, name: "Reminders", bundleId: "com.apple.reminders" }
if (desktopTodo) apps.push(finder, reminders)
let frontmost = apps[0]
// Safety gate facts. FAKE_FOCUSED / FAKE_POINT / FAKE_MENU: JSON of what the helper would report.
const json = (name, fallback) => (process.env[name] ? JSON.parse(process.env[name]) : fallback)
const focused = json("FAKE_FOCUSED", { focused: true, pid: 101, role: "AXTextArea", ancestors: ["AXScrollArea", "AXWindow", "AXApplication"] })
const pointed = json("FAKE_POINT", { found: true, pid: 101, role: "AXButton", title: "OK", ancestors: ["AXWindow", "AXApplication"] })
const menu = json("FAKE_MENU", { menuBar: true, hasUndo: true })
// FAKE_FIELD_VALUE set: the focused element is a text field holding this value; typing appends.
// FAKE_DROP_TYPING=n: the next n typed texts are lost, as when an app drops early input.
let fieldValue = process.env.FAKE_FIELD_VALUE
let targetValue = process.env.FAKE_TARGET_VALUE
const targetRef = process.env.FAKE_TARGET_REF
let typingDrops = Number(process.env.FAKE_DROP_TYPING ?? 0)
let clipboardText
let tablePresent = process.env.FAKE_TABLE_REMOVES_ON_RETURN === "1"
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

const testWindows = process.env.FAKE_WINDOW_TEST === "1" ? new Map([
  [11, { pid: 101, owner: "TextEdit", title: `Draft ${SECRET_KEY}`, state: "normal", focused: true }],
  [12, { pid: 101, owner: "TextEdit", title: "Another draft", state: "minimized", focused: false }],
  [21, { pid: 102, owner: "Notes", title: "A note", state: "normal", focused: false }],
  [22, { pid: 102, owner: "Notes", title: "Minimized note", state: "minimized", focused: false }],
  [31, { pid: 103, owner: "Terminal", title: "Terminal", state: "normal", focused: false }],
  [41, { pid: 104, owner: "System Settings", title: "Privacy & Security", state: "normal", focused: false }],
  [51, { pid: 107, owner: "Safari", title: "Safari", state: "normal", focused: false }],
].map(([id, window]) => [id, { ...window, windowId: id, x: 100, y: 80, width: 600, height: 400, displayId: 7 }])) : undefined
if (testWindows) apps.push({ pid: 107, name: "Safari", bundleId: "com.apple.Safari" })

function targetWindow({ windowId, approvedPids }) {
  const window = managedWindow(windowId)
  if (!window) throw Object.assign(new Error("No accessible window. Use computer_list_windows again."), { code: "not_found" })
  return approvedPids.includes(window.pid)
    ? { pid: window.pid, windowToken: `token-${windowId}`, focusedInApp: true, title: window.title }
    : { pid: window.pid }
}

function managedWindow(windowId) {
  if (windowId === 3 && openDocument) {
    return { windowId: 3, pid: 101, owner: "TextEdit", title: openDocument, state: "normal", focused: frontmost.pid === 101 }
  }
  return testWindows?.get(windowId)
}

function manageWindow(method, { windowId, windowToken, action, placement, displayId, ...fields }) {
  const window = managedWindow(windowId)
  if (!window || windowToken !== `token-${windowId}` || process.env.FAKE_WINDOW_STALE === "1") {
    throw Object.assign(new Error("The target window changed or closed."), { code: "not_found" })
  }
  if (process.env.FAKE_WINDOW_OUTCOME === "not_applied") return { outcome: "not_applied", window, message: "The app did not apply the window operation." }
  if (method === "set_window_bounds") {
    for (const field of ["x", "y", "width", "height"]) if (fields[field] !== undefined) window[field] = fields[field]
  } else if (placement) {
    if (displayId) window.displayId = displayId
    window.x = 420
    return { outcome: "adjusted", window, message: "The app applied different bounds." }
  } else if (action === "close") {
    if (process.env.FAKE_WINDOW_CLOSE_DIALOG === "1") return { outcome: "needs_user", window, message: "The app opened a dialog." }
    if (windowId === 3) {
      openDocument = undefined
      frontmost = apps.find((app) => app.pid === 101)
    } else testWindows?.delete(windowId)
    return { outcome: "closed", window: null }
  } else {
    if (action === "focus") window.focused = true
    const states = { minimize: "minimized", restore: "normal", maximize: "maximized", enter_full_screen: "full_screen", exit_full_screen: "normal" }
    if (states[action]) window.state = states[action]
  }
  return { outcome: "applied", window }
}

const todoText = "Water the plants\nReturn library books\n"
const sampleFile = process.env.FAKE_SVG === "1" ? "black.svg" : "TODO.txt"
let documentText = sampleFile === "black.svg" ? '<svg width="50" height="50"><rect width="200" height="200"/></svg>' : todoText
let documentSaved = true
let finderFolder = "Home"
let finderSelection = []
let openDocument
let openPreview
let reminderDraft
const savedReminders = []
let liveState
let desktopStateNumber = 0

// A test can change these facts between native calls, as if the user changed the screen.
const finderControls = () => process.env.FAKE_FINDER_STATE
  ? JSON.parse(fs.readFileSync(process.env.FAKE_FINDER_STATE, "utf8"))
  : {}
const selectedFiles = (controls) => Object.hasOwn(controls, "selection") ? controls.selection : finderSelection
const finderFiles = (controls) => finderFolder === "Desktop" ? [
  { ref: "f-todo", name: sampleFile },
  { ref: "f-private", name: "Personal.txt" },
  ...(controls.duplicate ? [{ ref: "f-other", name: "TODO.md" }] : []),
] : []
const finderNodes = () => {
  const controls = finderControls()
  const files = finderFiles(controls)
  const selection = selectedFiles(controls)
  return [
    ...files.flatMap(({ ref, name }) => [
      { ref: `${ref}-name`, role: "AXTextField", value: name },
      { ref: `${ref}-cell`, role: "AXCell", children: [`${ref}-name`] },
      { ref, role: "AXRow", children: [`${ref}-cell`], ...(selection?.includes(ref) ? { selected: true } : {}) },
    ]),
    { ref: "f-list", role: "AXOutline", finderFileList: true, children: files.map(({ ref }) => ref) },
    { ref: "f-view", role: "AXButton", title: controls.viewLabel ?? "List view" },
    { ref: "f-window", role: "AXWindow", title: finderFolder, children: ["f-list", "f-view"] },
  ]
}
const reminderNodes = () => {
  const rows = savedReminders.flatMap((value, index) => [
    { ref: `r-name-${index}`, role: "AXStaticText", value },
    { ref: `r-row-${index}`, role: "AXRow", children: [`r-name-${index}`] },
  ])
  if (reminderDraft !== undefined) rows.push({ ref: "r-draft", role: "AXTextField", value: reminderDraft })
  return [
    ...rows,
    { ref: "r-list", role: "AXList", children: rows.filter((node) => node.role !== "AXStaticText").map((node) => node.ref) },
    { ref: "r-add", role: "AXButton", title: "New Reminder" },
    { ref: "r-window", role: "AXWindow", title: "Reminders", children: ["r-add", "r-list"] },
  ]
}

function checkRef(stateId, ref) {
  if (stateId !== liveState?.stateId || !liveState.nodes.some((node) => node.ref === ref)) {
    throw Object.assign(new Error("Stale state. Use a fresh ref."), { code: "not_found" })
  }
}

function selectionResult(selection, labelFor, expectedRef, focusId) {
  if (selection == null) return { focusId }
  return {
    focusId,
    items: selection.map((ref) => ({
      id: ref,
      root: "scratch-root",
      nodes: [
        { ref: "scratch-name", role: "AXStaticText", value: labelFor(ref) },
        { ref: "scratch-root", role: "AXRow", children: ["scratch-name"] },
      ],
      matchesRef: ref === expectedRef,
    })),
  }
}

const handlers = {
  permissions: () => ({ axTrusted: true, screenRecordingAvailable: true, screenRecordingGranted: true, escStopAvailable: true }),
  list_apps: () => ({ apps }),
  frontmost_app: () => frontmost,
  window_title: (params) => ({ title: params.pid === 104 && settingsTitle ? settingsTitle : null }),
  host_app: () => ({ found: true, viaParent: true, apps: [{ pid: 103, name: "Terminal", bundleId: "com.apple.Terminal" }], excludedFromScreenshots: true }),
  stop_status: status,
  set_stop_armed: (params) => ((armed = params.armed === true), status()),
  resume: () => ((stopped = false), status()),
  hide_apps: (params) => ({ hidden: params.pids ?? [] }),
  unhide_apps: (params) => ({ unhidden: params.pids ?? [] }),
  // A tiny TextEdit window: text (no press action), a working button, a button whose press fails.
  focused_element: ({ pid }) => {
    if (desktopTodo && pid === finder.pid) return { focused: true, pid, role: "AXOutline", ancestors: ["AXWindow"] }
    if (desktopTodo && pid === reminders.pid) return reminderDraft === undefined
      ? { focused: true, pid, role: "AXWindow" }
      : { focused: true, pid, role: "AXTextField", value: reminderDraft, ancestors: ["AXList", "AXWindow"] }
    if (fieldValue !== undefined) return { focused: true, pid: 101, role: "AXTextField", value: fieldValue, ancestors: ["AXWindow", "AXApplication"] }
    return focused
  },
  selected_items: ({ pid, stateId, ref }) => {
    if (ref) checkRef(stateId, ref)
    if (pid === finder.pid) {
      const controls = finderControls()
      const files = finderFiles(controls)
      return selectionResult(selectedFiles(controls), (ref) => files.find((file) => file.ref === ref)?.name, ref, "f-list")
    }
    if (pid === 102) return selectionResult(notesSelected ? [notesSelected] : [], (ref) => ref === "n4" ? "Groceries" : "Server keys", ref, "n3")
    return {}
  },
  element_at_point: () => pointed,
  menu_info: () => menu,
  record_status: () => ({ recording: false }),
  capture_display: ({ screenshotTextScope }) => ({
    screenshot: "",
    frame: { frameId: "frame-1", width: 100, height: 100 },
    ...(process.env.FAKE_SCREEN_TEXT && screenshotTextScope?.approvedPids.includes(frontmost.pid) ? { screenshotTextCandidates: [
      { id: 0, variants: ["Quarterly report"] },
      { id: 1, variants: [SECRET_KEY] },
      { id: 2, variants: ["looks harmless", SECRET_KEY] },
    ] } : {}),
  }),
  reveal_screenshot_text: () => ({ screenshot: "iVBORw0KGgo=" }),
  capture_window: ({ windowId, includeFloating }) => {
    if (windowId === 99 && includeFloating !== true) {
      throw Object.assign(new Error("Window 99 is not on screen."), { code: "not_found" })
    }
    return { screenshot: "iVBORw0KGgo=", frame: { frameId: "frame-99", width: 100, height: 100 } }
  },
  click: () => ({ ok: true }),
  press_key: (params) => {
    const receivingPid = params.targetPID ?? frontmost.pid
    if (desktopTodo && receivingPid === finder.pid) {
      if (params.key === "cmd+shift+d") {
        finderFolder = "Desktop"
        finderSelection = []
      }
      if (params.key === "escape") openPreview = undefined
      if (params.key === "cmd+o") {
        const controls = finderControls()
        const selection = Object.hasOwn(controls, "selectionAtOpen") ? controls.selectionAtOpen : selectedFiles(controls)
        const { stateId, ref, name } = params.expectedItem ?? {}
        checkRef(stateId, ref)
        const file = finderFiles(controls).find((file) => file.ref === selection?.[0])
        const code = selection == null ? "selection_unverified" : selection.length > 1 ? "selection_ambiguous"
          : file?.ref !== ref || file.name !== name ? "selection_changed" : undefined
        if (code) throw Object.assign(new Error("Finder's live selection did not match at dispatch."), { code })
        record({ event: "open_dispatched", name: file.name })
        openDocument = file.name
        frontmost = apps.find((app) => app.pid === 101)
      }
    }
    if (process.env.FAKE_TABLE_REMOVES_ON_RETURN === "1" && params.key === "return") tablePresent = false
    if (desktopTodo && receivingPid === 101 && params.key === "cmd+s" && openDocument) documentSaved = true
    if (desktopTodo && receivingPid === reminders.pid && params.key === "return" && reminderDraft) {
      savedReminders.push(reminderDraft)
      reminderDraft = undefined
    }
    if (process.env.FAKE_RETURN_ADDS && params.key === "return") {
      addedRows.push({ ref: `r${addedRows.length + 1}`, role: "AXButton", title: `Item ${addedRows.length + 1}` })
    }
    if (params.key === "cmd+v") {
      // Clipboard paste: independent of Unicode typing, but still subject to scripted drops.
      if (typingDrops > 0) typingDrops -= 1
      else if (process.env.FAKE_PASTE_FAIL !== "1" && clipboardText !== undefined) {
        if (fieldValue !== undefined) fieldValue += clipboardText
        if (targetValue !== undefined) targetValue += clipboardText
      }
    }
    return { ok: true, key: params.key }
  },
  get_app_state: (params) => {
    const state = desktopTodo ? desktopAppState(params) : staticAppState(params)
    if (params.scratch) return { ...state, stateId: `scratch-${params.pid}` }
    liveState = state
    return state
  },
  ax_action: (params) => {
    if (params.ref === "e4") throw new Error("AX press failed on e4.")
    if (desktopTodo && params.action === "select_finder_row") {
      checkRef(params.stateId, params.ref)
      if (selectedFiles(finderControls()) == null) {
        throw Object.assign(new Error("Finder's file list is not focused."), { code: "selection_unverified" })
      }
      finderSelection = [params.ref]
    }
    if (desktopTodo && params.ref === "r-add") {
      checkRef(params.stateId, params.ref)
      reminderDraft = ""
    }
    if (desktopTodo && params.ref === "d-body" && params.action === "set_value") {
      checkRef(params.stateId, params.ref)
      if (documentText && params.value !== documentText && !params.replaceEntireText) {
        throw new Error("set_value would replace the entire text area. Use computer_edit_text for a partial edit.")
      }
      documentText = params.value
      documentSaved = false
      return { ok: true, ref: params.ref, verified: true }
    }
    return { ok: true, ref: params.ref }
  },
  focus_element: ({ stateId, ref }) => {
    checkRef(stateId, ref)
    return { focused: true, ref }
  },
  edit_text: ({ stateId, ref, anchor, find, replace, expectedMatches }) => {
    checkRef(stateId, ref)
    if (anchor?.name !== openDocument || frontmost.pid !== 101) throw new Error("The named document is no longer focused.")
    const matches = documentText.split(find).length - 1
    if (matches !== expectedMatches) throw new Error(`Expected ${expectedMatches} matches but found ${matches}. Nothing changed.`)
    documentText = documentText.replaceAll(find, () => replace)
    documentSaved = false
    return { verified: true, replacements: matches, ref }
  },
  click_ref: (params) => {
    if (desktopTodo && params.ref.startsWith("f-")) {
      checkRef(params.stateId, params.ref)
      // A center click does not select an offscreen Finder row.
      if (params.ref !== "f-todo") finderSelection = [params.ref]
    }
    return { clicked: true, ref: params.ref }
  },
  ocr: () => ({ text: ocrLines, boxes: ocrLines.map((text) => ({ text, x: 5, y: 5 })) }),
  find_text: (params) => ({
    matches: ocrLines
      .filter((line) => line.toLowerCase().includes(String(params.query).toLowerCase()))
      .map((line) => ({ text: line, x: 10, y: 10, width: 5, height: 5, confidence: 1, frameId: params.frameId })),
  }),
  clipboard_read: () => clipboardText !== undefined
    ? { text: clipboardText, length: clipboardText.length }
    : { text: `password: ${SECRET_KEY}`, length: 46 },
  clipboard_write: ({ text = "" }) => {
    clipboardText = text
    return { ok: true, length: text.length }
  },
  element_text: (params) => {
    if (desktopTodo && params.ref === "d-body") {
      checkRef(params.stateId, params.ref)
      return { ref: params.ref, text: documentText.slice(0, params.maxChars) }
    }
    if (targetRef && params.ref === targetRef) {
      return { ref: params.ref, text: (targetValue ?? "").slice(0, params.maxChars ?? 20000) }
    }
    return { ref: params.ref, text: `${notesBody}\n${"lorem ".repeat(500)}`.slice(0, params.maxChars ?? 20000) }
  },
  list_windows: ({ includeState, approvedPids, closeOnlyPids }) => ({
    windows: testWindows ? [...testWindows.values()].filter((window) =>
      window.state !== "minimized" || includeState && approvedPids.includes(window.pid)).map((window) => ({
      ...window,
      ...includeState && approvedPids.includes(window.pid) && !(process.env.FAKE_NO_WINDOW_CONTROLS && window.windowId === 11)
        ? { accessible: true, canClose: true } : {},
      ...includeState && closeOnlyPids?.includes(window.pid) ? { canClose: !(process.env.FAKE_NO_NOTES_CLOSE && window.windowId === 21) } : {},
    })) : [
      { windowId: 1, pid: 101, owner: "TextEdit", title: "Untitled" },
      { windowId: 2, pid: 102, owner: "Notes", title: `Server keys ${SECRET_KEY}` },
      ...(openDocument ? [managedWindow(3)] : []),
      ...(openPreview ? [{ windowId: 99, pid: finder.pid, owner: "Finder", title: "Quick Look" }] : []),
    ],
  }),
  window_ids: () => ({ windowIds: testWindows ? [...testWindows.keys()] : [1, 2, ...(openDocument ? [3] : []), ...(openPreview ? [99] : [])] }),
  window_target: (params) => targetWindow({ ...params, approvedPids: [...params.approvedPids, params.closeOnlyPid].filter(Boolean) }),
  item_window: ({ pid, name, mode, inspect }) => {
    if (pid !== frontmost.pid) return {}
    if (mode === "preview") return inspect && pid === finder.pid && openPreview === name
      ? { windowId: 99, pid, title: "Quick Look", owner: "Finder", focused: true } : {}
    return pid === 101 && name === openDocument ? managedWindow(3) : {}
  },
  document_status: ({ windowId, windowToken, includes }) => {
    if (windowId !== 3 || windowToken !== "token-3") throw new Error("The document window changed.")
    return { saved: process.env.FAKE_SAVED_UNKNOWN === "1" ? null : documentSaved, readable: true, matches: includes.map((term) => documentText.includes(term)) }
  },
  window_action: (params) => manageWindow("window_action", params),
  set_window_bounds: (params) => manageWindow("set_window_bounds", params),
  place_window: (params) => manageWindow("place_window", params),
  launch_app: (params) => {
    if (desktopTodo) {
      frontmost = apps.find((app) => [app.name, app.bundleId].includes(params.identifier)) ?? frontmost
    }
    return { launched: params.identifier }
  },
  activate_app: ({ pid }) => {
    if (process.env.FAKE_ACTIVATION_FAIL !== "1") frontmost = apps.find((app) => app.pid === pid) ?? frontmost
    return { activated: true, pid }
  },
  open_item_in_app: (params) => {
    const item = params.expectedItem ?? params
    checkRef(item.stateId, item.ref)
    const controls = finderControls()
    if (!finderFiles(controls).some(({ ref, name }) => ref === item.ref && name === item.name)) {
      throw Object.assign(new Error("The named item does not match the selection."), { code: "selection_changed" })
    }
    if (params.mode === "preview") {
      if (params.quickLookSpace && openPreview) {
        if (openPreview !== item.name) throw Object.assign(new Error("A different Quick Look panel is open."), { code: "selection_changed" })
        return { opened: true, app: "Quick Look", pid: finder.pid }
      }
      if (!params.quickLookSpace && controls.quickLookMenuNoOp) {
        return { opened: true, app: "Quick Look", pid: finder.pid, dispatchedVia: "finder_quick_look_menu" }
      }
      openPreview = controls.previewName ?? item.name
      frontmost = finder
      return { opened: true, app: "Quick Look", pid: finder.pid, dispatchedVia: params.quickLookSpace || controls.noQuickLookMenu ? "finder_space" : "finder_quick_look_menu" }
    }
    openDocument = item.name
    frontmost = apps.find((app) => app.name === (params.appName ?? "TextEdit")) ?? frontmost
    return { opened: true, app: params.appName ?? frontmost.name, pid: frontmost.pid }
  },
  type_text: (params) => {
    if (stopped) throw Object.assign(new Error("stopped_by_user"), { code: "permission_missing" })
    if (params.text === "PRESS_ESC" && armed) {
      stopped = true
      armed = false
      out({ event: "user_stop", key: "escape", at: new Date().toISOString() })
    }
    const via = params.via ?? "unicode"
    // FAKE_UNICODE_FAIL / FAKE_KEYS_FAIL: that delivery method is ignored by the app.
    const lost = typingDrops > 0 || (via === "keys" ? process.env.FAKE_KEYS_FAIL === "1" : process.env.FAKE_UNICODE_FAIL === "1")
    if (typingDrops > 0) typingDrops -= 1
    if (!lost) {
      if (desktopTodo && (params.targetPID ?? frontmost.pid) === reminders.pid && reminderDraft !== undefined) reminderDraft += params.text
      if (fieldValue !== undefined) fieldValue += params.text
      if (targetValue !== undefined) targetValue += params.text
    }
    return { ok: true, length: lost ? 0 : String(params.text ?? "").length, via }
  },
}

function desktopAppState(params) {
  const stateId = `desktop-${++desktopStateNumber}`
  if (params.pid === finder.pid) {
    const roots = ["f-window"]
    const nodes = finderNodes()
    // In a small live observation the target's row may be missing.
    if (params.maxNodes < 40) {
      nodes.find((node) => node.ref === "f-list").children = []
      return { stateId, roots, focusedRoot: "f-window", nodes: nodes.filter((node) => !node.ref.startsWith("f-todo")) }
    }
    if (finderControls().otherWindow) {
      roots.push("f-other-window")
      nodes.push(
        { ref: "f-background-name", role: "AXTextField", value: "TODO.md" },
        { ref: "f-background-row", role: "AXRow", children: ["f-background-name"] },
        { ref: "f-background-list", role: "AXOutline", finderFileList: true, children: ["f-background-row"] },
        { ref: "f-other-window", role: "AXWindow", title: "Other folder", children: ["f-background-list"] },
      )
    }
    return { stateId, roots, focusedRoot: "f-window", nodes }
  }
  if (params.pid === reminders.pid) return { stateId, roots: ["r-window"], nodes: reminderNodes() }
  if (params.pid === 101 && openDocument) {
    // FAKE_DOC_TABLE=1: a 2x2 table stored as structured content, absent from plain document text.
    const tableNodes = process.env.FAKE_DOC_TABLE === "1" ? [
      { ref: "d-t1", role: "AXStaticText", value: "IATA" },
      { ref: "d-t2", role: "AXStaticText", value: "ICAO" },
      { ref: "d-tr1", role: "AXRow", children: ["d-tc1", "d-tc2"] },
      { ref: "d-tc1", role: "AXCell", children: ["d-t1"] },
      { ref: "d-tc2", role: "AXCell", children: ["d-t2"] },
      { ref: "d-t3", role: "AXStaticText", value: "SIN" },
      { ref: "d-t4", role: "AXStaticText", value: "WSSS" },
      { ref: "d-tr2", role: "AXRow", children: ["d-tc3", "d-tc4"] },
      { ref: "d-tc3", role: "AXCell", children: ["d-t3"] },
      { ref: "d-tc4", role: "AXCell", children: ["d-t4"] },
      { ref: "d-tbl", role: "AXTable", children: ["d-tr1", "d-tr2"] },
    ] : []
    return { stateId, roots: ["d-window"], nodes: [
      { ref: "d-body", role: "AXTextArea", value: documentText },
      ...tableNodes,
      { ref: "d-window", role: "AXWindow", title: openDocument, children: ["d-body", ...(tableNodes.length ? ["d-tbl"] : [])] },
    ] }
  }
  return staticAppState(params)
}

function staticAppState(params) {
  if (params.pid === 102) return { stateId: "state-102", roots: ["n1"], nodes: notesNodes() }
  const tableNodes = tablePresent
    ? [
        { ref: "t1", role: "AXStaticText", value: "IATA" },
        { ref: "tc1", role: "AXCell", children: ["t1"] },
        { ref: "tr1", role: "AXRow", children: ["tc1"] },
        { ref: "tbl", role: "AXTable", children: ["tr1"] },
      ]
    : []
  // FAKE_MENUBAR=1: menu bar controls live outside the window tree, like the real helper.
  const menuNodes = process.env.FAKE_MENUBAR === "1" ? [
    { ref: "m-table", role: "AXMenuItem", title: "Table", menubar: true },
    { ref: "m-format-menu", role: "AXMenu", children: ["m-table"], menubar: true },
    { ref: "m-format", role: "AXMenuBarItem", title: "Format", children: ["m-format-menu"], menubar: true },
    { ref: "m-bar", role: "AXMenuBar", children: ["m-format"], menubar: true },
    { ref: "m-format-btn", role: "AXButton", title: "Format" },
  ] : []
  return {
    ...(params.includeScreenshot ? { screenshot: "iVBORw0KGgo=", frame: { frameId: "frame-2", width: 10, height: 10 } } : {}),
    stateId: `state-${params.pid}`,
    roots: params.pid === 101 ? ["e1"] : [],
    nodes:
      params.pid === 101
        ? [
            ...tableNodes,
            ...menuNodes,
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
            { ref: "e1", role: "AXWindow", title: "Untitled", children: ["e2", "e3", "e4", "e5", "e6", "e8", ...tableNodes.map((node) => node.ref), ...addedRows.map((row) => row.ref), ...(process.env.FAKE_SWATCHES ? ["s1", "s2", "s3", "s4"] : [])] },
          ]
        : [],
  }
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
