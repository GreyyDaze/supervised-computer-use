import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter, on, once } from "node:events"
import { NativeTimeoutError } from "../../src/core/bridge.ts"
import {
  describe,
  describePermissionError,
  guideSetup,
  isOpencodeService,
  missingSteps,
  openPage,
  SETTINGS_URLS,
  type GuideOptions,
  type PermissionReport,
} from "../../src/core/permission-setup.ts"

const ok: PermissionReport = {
  axTrusted: true,
  screenRecordingAvailable: true,
  screenRecordingGranted: true,
  permissionHolder: "/System/Applications/Utilities/Terminal.app",
}
const service = "/opt/homebrew/Cellar/opencode-v2/2.4.2/bin/opencode"
const launcher = "/Users/x/Library/Application Support/supervised-computer-use/bin/Supervised Computer Use"
const launcherReady: PermissionReport = { ...ok, permissionHolder: launcher }

function setup(report: PermissionReport) {
  const events = new EventEmitter()
  const calls: string[] = []
  const messages: string[] = []
  let current = report
  const record = (call: string) => {
    calls.push(call)
    events.emit(call)
  }
  const options: GuideOptions = {
    report,
    check: async () => {
      record("check")
      return current
    },
    notify: (text) => void messages.push(text),
    openPage: (step) => record(`open:${step.id}`),
    request: async (kind) => record(`request:${kind}`),
    watch: async (signal) => {
      const changes = on(events, "change", { signal })
      record("watch")
      return {
        async wait() {
          record("wait")
          const { value } = await changes.next()
          return value?.[0] === true
        },
        close() {
          void changes.return?.()
          record("close")
        },
      }
    },
  }
  return {
    options,
    calls,
    messages,
    change(next: PermissionReport, screenRecordingChanged = false) {
      current = next
      events.emit("change", screenRecordingChanged)
    },
    async waitFor(call: string, count = 1) {
      while (calls.filter((item) => item === call).length < count) await once(events, call)
    },
  }
}

test("nothing missing: no setup, OK message", async () => {
  assert.deepEqual(missingSteps(ok), [])
  assert.match(describe(ok), /Permissions OK/)
  await guideSetup({ report: ok, notify: () => assert.fail("posted progress"), watch: () => assert.fail("started a watcher") })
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
  assert.match(step.instructions, /allowed, but capture is blocked/)
})

test("first-time setup tells the user to enable the launcher with no legacy advice", () => {
  const report = { ...launcherReady, axTrusted: false, screenRecordingAvailable: false, screenRecordingGranted: false }
  const text = describe(report) + missingSteps(report).map((step) => step.instructions).join(" ")
  assert.doesNotMatch(text, /\/Users|Finder|minus|current launcher|\/(?:supervised-)?computer-use check/)
  assert.match(text, /turn on the switch next to "Supervised Computer Use"/)
  assert.match(describe(report), /^\[For the user only/)
  assert.match(describe(report), /System Settings will open to each permission/)
  assert.ok(isOpencodeService(service))
})

test("the replacement summary and steps cover both permissions when Screen Recording's reply is ambiguous", () => {
  const report: PermissionReport = {
    ...launcherReady,
    axTrusted: false,
    screenRecordingAvailable: false,
    screenRecordingGranted: false,
    permissionEntries: { accessibility: "stale", screen_recording: "unlisted" },
  }
  const [accessibility, screen] = missingSteps(report)
  assert.match(describe(report), /existing Accessibility .*entry needs to be replaced for the current launcher/)
  assert.match(describe(report), /If Screen Recording still lists an entry for the old launcher, remove it/)
  assert.match(describe(report), /System Settings will open.*After you remove an old entry, setup will ask macOS/)
  assert.match(accessibility.instructions, /select the old "Supervised Computer Use" entry and click the minus/)
  assert.match(screen.instructions, /if the old "Supervised Computer Use" entry is still listed, select it and click the minus/)
  assert.doesNotMatch(describe(report) + accessibility.instructions + screen.instructions, /\/Users|\/(?:supervised-)?computer-use check/)
})

test("Screen Recording still gets replacement advice if only the launcher identity shows the upgrade", () => {
  const report: PermissionReport = {
    ...launcherReady,
    screenRecordingAvailable: false,
    screenRecordingGranted: false,
    screenRecordingMayHaveOldEntry: true,
  }
  assert.match(describe(report), /If Screen Recording still lists an entry for the old launcher, remove it/)
  assert.match(missingSteps(report)[0].instructions, /if the old .* entry is still listed/)
  assert.doesNotMatch(missingSteps({ ...report, permissionEntries: { screen_recording: "listed" } })[0].instructions, /minus/)
})

test("a permission probe error explains a native timeout without exposing the native error", () => {
  const error = new NativeTimeoutError("permissions", 10_000)
  const message = describePermissionError(error)
  assert.match(message, /macOS permission check timed out.*If an Accessibility or Screen Recording prompt is open/)
  assert.doesNotMatch(message, /Native call|10000ms|\/(?:supervised-)?computer-use check|Documents/)
  assert.match(error.message, /Native call permissions timed out after 10000ms/)
  assert.match(describePermissionError(new Error("Provider executable not found")), /Provider executable not found/)
})

test("openPage opens the exact Settings page without bringing Finder forward", () => {
  const calls: string[][] = []
  const run = (command: string, args: string[]) => void calls.push([command, ...args])
  openPage(missingSteps({ ...ok, axTrusted: false, permissionHolder: service })[0], run)
  openPage(missingSteps({ ...launcherReady, screenRecordingAvailable: false })[0], run)
  assert.deepEqual(calls, [["/usr/bin/open", SETTINGS_URLS.accessibility], ["/usr/bin/open", SETTINGS_URLS.screen_recording]])
})

test("first-time setup opens each page immediately and waits for macOS before advancing", async () => {
  const initial = { ...launcherReady, axTrusted: false, screenRecordingAvailable: false, screenRecordingGranted: false }
  const guide = setup(initial)
  const finished = guideSetup(guide.options)
  await guide.waitFor("wait")
  assert.deepEqual(guide.calls, ["watch", "check", "open:accessibility", "request:accessibility", "check", "wait"])
  assert.match(guide.messages[0], /^\[For the user only.*\nStep 1\/2: Accessibility.*turn on the switch/)

  guide.change(initial) // an unrelated change is not approval
  await guide.waitFor("wait", 2)
  assert.equal(guide.messages.length, 1)

  guide.change({ ...initial, axTrusted: true })
  await guide.waitFor("wait", 3)
  assert.match(guide.messages[2], /Step 2\/2: Screen Recording/)
  assert.deepEqual(guide.calls.slice(-5), ["check", "open:screen_recording", "request:screen_recording", "check", "wait"])
  guide.change(launcherReady)
  assert.deepEqual(await finished, launcherReady)
  assert.match(guide.messages.at(-1)!, /ready\. You can close System Settings/)
  assert.equal(guide.calls.at(-1), "close")
})

test("settings opens even if the first permission request is still waiting on macOS", async () => {
  const guide = setup({ ...launcherReady, axTrusted: false })
  let finishRequest!: () => void
  const response = new Promise<void>((resolve) => { finishRequest = resolve })
  const finished = guideSetup({
    ...guide.options,
    async request(kind, signal) {
      await guide.options.request?.(kind, signal)
      await response
    },
  })
  await guide.waitFor("request:accessibility")
  assert.deepEqual(guide.calls, ["watch", "check", "open:accessibility", "request:accessibility"])
  guide.change(launcherReady)
  finishRequest()
  assert.deepEqual(await finished, launcherReady)
})

test("replacement waits for removal and re-requests from macOS automatically", async () => {
  const initial: PermissionReport = { ...launcherReady, axTrusted: false, permissionEntries: { accessibility: "stale" } }
  const guide = setup(initial)
  const finished = guideSetup(guide.options)
  await guide.waitFor("wait")
  assert.deepEqual(guide.calls, ["watch", "check", "open:accessibility", "wait"])
  assert.match(guide.messages[0], /Step 1\/1: Accessibility.*select the old .* click the minus/)

  const stillListed: PermissionReport = { ...initial, permissionEntries: { accessibility: "listed" } }
  guide.change(stillListed)
  await guide.waitFor("wait", 2)
  assert.ok(!guide.calls.includes("request:accessibility"), "a disabled but listed entry has not been removed")

  guide.change({ ...initial, permissionEntries: { accessibility: "unlisted" } })
  await guide.waitFor("wait", 3)
  assert.equal(guide.calls.filter((call) => call === "request:accessibility").length, 1)
  assert.match(guide.messages[1], /Requesting Accessibility.*turn on its switch/)
  guide.change(stillListed) // registration alone does not grant permission
  await guide.waitFor("wait", 4)
  assert.equal(guide.messages.length, 2)

  guide.change(launcherReady)
  assert.deepEqual(await finished, launcherReady)
  assert.doesNotMatch(guide.messages.join("\n"), /\/(?:supervised-)?computer-use check/)
})

test("Screen Recording remembers the upgrade after Accessibility is repaired and retries on the Screen Recording change", async () => {
  const screenMissing: PermissionReport = {
    ...launcherReady,
    screenRecordingAvailable: false,
    screenRecordingGranted: false,
  }
  const initial: PermissionReport = { ...screenMissing, axTrusted: false, permissionEntries: { accessibility: "stale" } }
  const guide = setup(initial)
  const finished = guideSetup(guide.options)
  await guide.waitFor("wait")
  guide.change({ ...initial, permissionEntries: { accessibility: "unlisted" } })
  await guide.waitFor("wait", 2)
  guide.change(screenMissing)
  await guide.waitFor("wait", 3)
  assert.ok(guide.calls.includes("open:screen_recording"))
  assert.ok(guide.messages.some((text) => /Step 2\/2: Screen Recording.*if the old .* click the minus/.test(text)))

  const screenRequests = () => guide.calls.filter((call) => call === "request:screen_recording").length
  guide.change(screenMissing) // an unrelated change with the same preflight result
  await guide.waitFor("wait", 4)
  assert.equal(screenRequests(), 1)

  guide.change(screenMissing, true) // the same result after the user removes the old row
  await guide.waitFor("wait", 5)
  assert.equal(screenRequests(), 2)
  assert.match(guide.messages.at(-1)!, /Requesting Screen Recording.*turn on its switch/)

  guide.change({ ...screenMissing, permissionEntries: { screen_recording: "listed" } }, true)
  await guide.waitFor("wait", 6)
  assert.equal(screenRequests(), 2, "the registered but not-yet-approved entry is left alone")
  guide.change(launcherReady, true)
  assert.deepEqual(await finished, launcherReady)
  assert.doesNotMatch(guide.messages.join("\n"), /\/(?:supervised-)?computer-use check/)
})

test("an unusable Screen Recording grant is repaired even without detailed entry status", async () => {
  const initial = { ...launcherReady, screenRecordingAvailable: false }
  const guide = setup(initial)
  const finished = guideSetup(guide.options)
  await guide.waitFor("wait")
  assert.deepEqual(guide.calls, ["watch", "check", "open:screen_recording", "wait"])
  assert.match(describe(initial), /existing Screen Recording .*entry needs to be replaced/)
  guide.change({ ...initial, screenRecordingGranted: false })
  await guide.waitFor("request:screen_recording")
  guide.change(launcherReady)
  assert.deepEqual(await finished, launcherReady)
})

test("stopping setup releases the watcher without waiting for another Settings event", async () => {
  const guide = setup({ ...launcherReady, axTrusted: false, screenRecordingAvailable: false })
  const controller = new AbortController()
  const finished = guideSetup({ ...guide.options, signal: controller.signal })
  await guide.waitFor("wait")
  controller.abort()
  await finished
  assert.equal(guide.calls.at(-1), "close")
  assert.ok(!guide.calls.includes("open:screen_recording"))
  assert.equal(guide.messages.length, 1)
})

test("a guide canceled while posting its step opens no page and requests nothing", async () => {
  const guide = setup({ ...launcherReady, axTrusted: false })
  const controller = new AbortController()
  await guideSetup({ ...guide.options, signal: controller.signal, notify: () => controller.abort() })
  assert.deepEqual(guide.calls, ["watch", "check", "close"])
})
