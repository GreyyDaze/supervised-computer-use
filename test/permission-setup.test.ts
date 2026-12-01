import { test } from "node:test"
import assert from "node:assert/strict"
import {
  describe,
  guideSetup,
  isOpencodeService,
  missingSteps,
  openPage,
  promptStep,
  SETTINGS_URLS,
  type PermissionReport,
} from "../src/core/permission-setup.ts"

const ok: PermissionReport = {
  axTrusted: true,
  screenRecordingAvailable: true,
  screenRecordingGranted: true,
  permissionHolder: "/System/Applications/Utilities/Terminal.app",
}
const service = "/opt/homebrew/Cellar/opencode-v2/2.4.2/bin/opencode"

test("nothing missing: no steps, OK message", () => {
  assert.deepEqual(missingSteps(ok), [])
  assert.match(describe(ok), /Permissions OK/)
})

test("missing items come in order: Accessibility, then Screen Recording", () => {
  const steps = missingSteps({ ...ok, axTrusted: false, screenRecordingAvailable: false, screenRecordingGranted: false })
  assert.deepEqual(steps.map((step) => step.id), ["accessibility", "screen_recording"])
  assert.equal(steps[0].settingsUrl, SETTINGS_URLS.accessibility)
  assert.match(steps[0].instructions, /turn on the switch next to "Terminal"/)
})

test("granted but blocked screen recording gets its own advice", () => {
  const [step] = missingSteps({ ...ok, screenRecordingAvailable: false, screenRecordingGranted: true })
  assert.equal(step.id, "screen_recording")
  assert.match(step.instructions, /allowed but still blocks/)
})

test("user text never shows file paths or a Finder step up front", () => {
  const helper = "/Users/x/Library/Application Support/supervised-computer-use/bin/Supervised Computer Use"
  const report = { ...ok, axTrusted: false, screenRecordingAvailable: false, screenRecordingGranted: false, permissionHolder: helper }
  const text = describe(report) + missingSteps(report).map((step) => step.instructions).join(" ")
  assert.doesNotMatch(text, /\/Users|Library|\.build/, "no paths")
  assert.doesNotMatch(text, /Finder|drag/, "no Finder or drag in the normal path")
  assert.match(text, /turn on the switch next to "Supervised Computer Use"/)
  assert.match(describe(report), /^\[For the user only/)
  assert.doesNotMatch(describe(report), /standalone/)
  assert.ok(isOpencodeService(service))
})

test("promptStep: asks macOS for its own prompt and names the app; opens nothing", async () => {
  const calls: string[][] = []
  const requested: string[] = []
  const run = (command: string, args: string[]) => void calls.push([command, ...args])
  await promptStep(missingSteps({ ...ok, axTrusted: false })[0], run, async (kind) => void requested.push(kind))
  assert.deepEqual(requested, ["accessibility"])
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], "osascript")
  assert.match(calls[0][2], /Click \\"Open System Settings\\" in the macOS prompt, then turn on the switch next to \\"Terminal\\"/)
  assert.ok(!calls.some((call) => call[0] === "open"), "the user opens System Settings from the macOS prompt")
})

test("promptStep still shows the notification when the macOS request fails", async () => {
  const calls: string[][] = []
  await promptStep(
    missingSteps({ ...ok, screenRecordingAvailable: false })[0],
    (command, args) => void calls.push([command, ...args]),
    async () => { throw new Error("helper missing") },
  )
  assert.equal(calls[0][0], "osascript")
})

test("openPage (fallback) opens the page, and reveals a bare program in Finder", () => {
  const calls: string[][] = []
  const run = (command: string, args: string[]) => void calls.push([command, ...args])
  openPage(missingSteps({ ...ok, axTrusted: false, permissionHolder: service })[0], run)
  assert.deepEqual(calls, [["open", SETTINGS_URLS.accessibility], ["open", "-R", service]])
  calls.length = 0
  openPage(missingSteps({ ...ok, axTrusted: false })[0], run)
  assert.deepEqual(calls, [["open", SETTINGS_URLS.accessibility]])
})

test("guided setup opens the page itself only if the prompt did not work in time", async () => {
  const stuckThenOk: PermissionReport[] = Array(12).fill({ ...ok, axTrusted: false })
  let i = 0
  const prompted: string[] = []
  const pages: string[] = []
  await guideSetup({
    check: async () => stuckThenOk[i++] ?? ok,
    notify: () => {},
    prompt: (step) => void prompted.push(step.id),
    openPage: (step) => void pages.push(step.id),
    sleep: async () => {},
    intervalMs: 2_000,
    fallbackMs: 10_000,
  })
  assert.deepEqual(prompted, ["accessibility"])
  assert.deepEqual(pages, ["accessibility"], "fallback opened the page once")

  i = 0
  const quick: PermissionReport[] = [{ ...ok, axTrusted: false }, ok]
  pages.length = 0
  await guideSetup({
    check: async () => quick[i++] ?? ok,
    notify: () => {},
    prompt: () => {},
    openPage: (step) => void pages.push(step.id),
    sleep: async () => {},
  })
  assert.deepEqual(pages, [], "user used the macOS prompt: we opened nothing")
})

test("guided setup goes one step at a time and waits for each", async () => {
  // Accessibility turns on after 2 checks, Screen Recording after 2 more.
  const reports: PermissionReport[] = [
    { ...ok, axTrusted: false, screenRecordingAvailable: false },
    { ...ok, axTrusted: false, screenRecordingAvailable: false },
    { ...ok, axTrusted: true, screenRecordingAvailable: false },
    { ...ok, axTrusted: true, screenRecordingAvailable: false },
    ok,
  ]
  let i = 0
  const opened: string[] = []
  const messages: string[] = []
  const final = await guideSetup({
    check: async () => reports[Math.min(i++, reports.length - 1)],
    notify: (text) => void messages.push(text),
    prompt: (step) => void opened.push(step.id),
    openPage: () => {},
    sleep: async () => {},
  })
  assert.deepEqual(opened, ["accessibility", "screen_recording"])
  assert.deepEqual(final, ok)
  assert.match(messages[0], /^\[For the user only\. Agent: do not open, click or change/)
  assert.match(messages[0], /Step 1\/2: Accessibility/)
  assert.ok(messages.some((m) => /Step 2\/2: Screen Recording/.test(m)))
  assert.match(messages.at(-1)!, /ready\. You can close System Settings/)
})

test("guided setup stops with clear advice when a step times out", async () => {
  const stuck = { ...ok, axTrusted: false }
  const opened: string[] = []
  const messages: string[] = []
  await guideSetup({
    check: async () => stuck,
    notify: (text) => void messages.push(text),
    prompt: (step) => void opened.push(step.id),
    openPage: () => {},
    sleep: async () => {},
    intervalMs: 1_000,
    timeoutMs: 3_000,
  })
  assert.deepEqual(opened, ["accessibility"])
  assert.match(messages.at(-1)!, /still not working.*\/computer-use check/)
})

test("nothing missing: guided setup opens nothing and says nothing", async () => {
  const messages: string[] = []
  await guideSetup({ check: async () => ok, notify: (t) => void messages.push(t), prompt: () => assert.fail("prompted") })
  assert.deepEqual(messages, [])
})

test("the Finder drag hint appears only in the fallback, for a bare program", async () => {
  const helper = "/Users/x/Library/Application Support/supervised-computer-use/bin/Supervised Computer Use"
  const stuck = { ...ok, axTrusted: false, permissionHolder: helper }
  let i = 0
  const messages: string[] = []
  await guideSetup({
    check: async () => (i++ < 12 ? stuck : { ...ok, permissionHolder: helper }),
    notify: (text) => void messages.push(text),
    prompt: () => {},
    openPage: () => {},
    sleep: async () => {},
    fallbackMs: 4_000,
  })
  assert.doesNotMatch(messages[0], /Finder/)
  assert.ok(messages.some((m) => /opened the page for you.*drag it in from the Finder window.*older version.*minus/.test(m)))
  assert.ok(messages.every((m) => !/\/Users/.test(m)), "no paths in any message")
})

test("stopping setup (/computer-use off) ends the guide without more prompts or pages", async () => {
  let stopped = false
  let checks = 0
  const prompted: string[] = []
  const pages: string[] = []
  await guideSetup({
    check: async () => {
      if (++checks === 3) stopped = true // user runs /computer-use off while waiting
      return { ...ok, axTrusted: false, screenRecordingAvailable: false }
    },
    notify: () => {},
    prompt: (step) => void prompted.push(step.id),
    openPage: (step) => void pages.push(step.id),
    sleep: async () => {},
    fallbackMs: 20_000,
    cancelled: () => stopped,
  })
  assert.deepEqual(prompted, ["accessibility"], "no second prompt after stopping")
  assert.deepEqual(pages, [], "no settings page opened after stopping")
})
