import { spawnSync } from "node:child_process"
import path from "node:path"
import { NativeBridge, NativeTimeoutError } from "./bridge.ts"

/**
 * Guided macOS permission setup.
 *
 * Every real task needs Accessibility (clicks, typing, AX tree) and Screen Recording
 * (screenshots). macOS checks the program that runs the helper, which is not always the
 * terminal the user sees (OpenCode 2.4+ runs tools in a launchd background service).
 * Open System Settings one permission at a time and recheck when macOS reports a change.
 * Only the user grants or removes permissions.
 */

export interface PermissionReport {
  axTrusted: boolean
  /** A real capture works. */
  screenRecordingAvailable: boolean
  /** What macOS reports as granted (may be true while capture is still blocked). */
  screenRecordingGranted?: boolean
  /** The program macOS checks: an .app bundle or a bare executable. */
  permissionHolder?: string
  /** Entry status, when macOS can distinguish it for the launcher. */
  permissionEntries?: Partial<Record<StepID, "stale" | "listed" | "unlisted">>
  /** The launcher has changed since setup, or predates launcher identity tracking. */
  screenRecordingMayHaveOldEntry?: boolean
}

export type StepID = "accessibility" | "screen_recording"

export interface SetupStep {
  id: StepID
  title: string
  settingsUrl: string
  holder: string
  replacement?: "required" | "possible"
  /** What the user has to do, in one or two sentences. */
  instructions: string
}

/**
 * These messages land in the chat the agent reads. Every one says the action is the user's,
 * so the agent never tries to flip a permission switch itself (it is also blocked by the gate).
 */
export const USER_ONLY =
  "[For the user only. Agent: do not open, click or change any of these settings; wait for the user.]"

export const SETTINGS_URLS: Record<StepID, string> = {
  accessibility: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Accessibility",
  screen_recording: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture",
}

const LAUNCHER_NAME = "Supervised Computer Use"

function isLauncherPath(holder: string): boolean {
  return path.isAbsolute(holder) && holder.endsWith(`/supervised-computer-use/bin/${LAUNCHER_NAME}`)
}

/** True when the holder is OpenCode's background service binary rather than a terminal app. */
export function isOpencodeService(holder: string | undefined): boolean {
  return !!holder && !holder.endsWith(".app") && path.basename(holder) === "opencode"
}

/** The missing permissions, in the order the user should fix them. */
export function missingSteps(report: PermissionReport, replacingLauncher = report.permissionEntries?.accessibility === "stale"): SetupStep[] {
  const holder = report.permissionHolder ?? LAUNCHER_NAME
  const name = holderName(holder)
  const launcher = isLauncherPath(holder)
  const steps: SetupStep[] = []
  const add = (id: StepID, title: string, pane: string) => {
    const blocked = id === "screen_recording" && report.screenRecordingGranted === true
    const entry = report.permissionEntries?.[id]
    let replacement: SetupStep["replacement"]
    if (launcher && (entry === "stale" || blocked)) {
      replacement = "required"
    } else if (launcher && id === "screen_recording" && entry !== "listed" &&
      (replacingLauncher || report.screenRecordingMayHaveOldEntry)) {
      replacement = "possible"
    }
    const location = `In Privacy & Security > ${pane},`
    let instructions = `${location} turn on the switch next to "${name}".`
    if (replacement === "required") {
      instructions = `${location} select the old "${name}" entry and click the minus (−) button. Setup will ask macOS to add the current launcher, then wait for you to turn it on.`
    } else if (replacement === "possible") {
      instructions = `${location} if the old "${name}" entry is still listed, select it and click the minus (−) button. Setup will ask macOS to add the current launcher. Turn on the switch when the current entry appears.`
    } else if (blocked) {
      instructions = `macOS reports that "${name}" is allowed, but capture is blocked. ${location} switch it off and back on.`
    }
    if (id === "screen_recording" && holder.endsWith(".app")) {
      instructions += ` If macOS asks to restart ${name}, choose "Quit & Reopen".`
    }
    steps.push({
      id,
      title,
      settingsUrl: SETTINGS_URLS[id],
      holder,
      replacement,
      instructions,
    })
  }
  if (!report.axTrusted) add("accessibility", "Accessibility (clicks and typing)", "Accessibility")
  if (!report.screenRecordingAvailable) {
    add("screen_recording", "Screen Recording (screenshots)", "Screen & System Audio Recording")
  }
  return steps
}

/** One-message summary of what is missing and what happens next. No file paths: users never need them. */
export function describe(report: PermissionReport, steps = missingSteps(report)): string {
  if (steps.length === 0) return "Permissions OK: Accessibility and Screen Recording are both working."
  const name = holderName(report.permissionHolder ?? LAUNCHER_NAME)
  const replacements = steps.filter((step) => step.replacement === "required").map((step) => step.title)
  const possibleScreenReplacement = steps.some((step) => step.replacement === "possible")
  const navigation = "System Settings will open to each permission in order."
  if (replacements.length || possibleScreenReplacement) {
    return [
      USER_ONLY,
      replacements.length
        ? `The existing ${replacements.join(" and ")} ${replacements.length === 1 ? "entry needs" : "entries need"} to be replaced for the current launcher, "${name}".`
        : `Computer use needs Screen Recording for the current launcher, "${name}".`,
      possibleScreenReplacement && "If Screen Recording still lists an entry for the old launcher, remove it when that pane opens.",
      `${navigation} After you remove an old entry, setup will ask macOS to add the current launcher.`,
    ].filter(Boolean).join("\n")
  }
  return [
    USER_ONLY,
    `Computer use needs ${steps.length === 1 ? "one macOS permission" : "two macOS permissions"} for "${name}": ${steps.map((step) => step.title).join(", ")}.`,
    `${navigation} Turn on the switches there; setup will continue when macOS confirms the permissions are working.`,
  ].join("\n")
}

export function describePermissionError(error: unknown): string {
  if (error instanceof NativeTimeoutError) {
    return "The macOS permission check timed out. If an Accessibility or Screen Recording prompt is open, respond to it first."
  }
  return `Permission check failed: ${error instanceof Error ? error.message : String(error)}`
}

export async function readPermissions(signal?: AbortSignal): Promise<PermissionReport> {
  const bridge = new NativeBridge()
  try {
    return await bridge.call<PermissionReport>("permissions", { setup: true }, null, signal)
  } finally {
    bridge.close(signal?.aborted)
  }
}

/** Short name of the app to switch on, as System Settings lists it. */
export function holderName(holder: string): string {
  return holder.endsWith(".app") ? path.basename(holder, ".app") : path.basename(holder)
}

function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
}

type Run = (command: string, args: string[]) => unknown
const defaultRun: Run = (command, args) => spawnSync(command, args)

/** A macOS notification: visible on top of System Settings, never seen by the agent. */
export function showNotification(title: string, message: string, run: Run = defaultRun): void {
  run("osascript", ["-e", `display notification ${appleScriptString(message)} with title ${appleScriptString(title)}`])
}

/** Setup progress text without the agent-facing marker, for on-screen notifications. */
export function forScreen(text: string): string {
  return text.replace(USER_ONLY, "").trim()
}

async function requestPermission(kind: StepID, signal: AbortSignal): Promise<void> {
  const bridge = new NativeBridge()
  try {
    await bridge.call("request_permission", { kind }, null, signal)
  } finally {
    bridge.close(signal.aborted)
  }
}

function openSettings(command: string, args: string[]): void {
  const result = spawnSync(command, args, { encoding: "utf8" })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(result.stderr.trim() || "System Settings could not be opened.")
}

/** Open the permission page during the user's setup command. Keep it in the foreground. */
export function openPage(step: SetupStep, run: Run = openSettings): void {
  run("/usr/bin/open", [step.settingsUrl])
}

interface PermissionWatch {
  /** Whether this update includes a change to the Screen Recording list. */
  wait: () => Promise<boolean>
  close: () => void
}

interface PermissionRevision {
  revision: number
  screenRecordingRevision?: number
}

async function watchPermissions(signal: AbortSignal): Promise<PermissionWatch> {
  const bridge = new NativeBridge()
  const close = () => bridge.close(signal.aborted)
  try {
    let seen = await bridge.call<PermissionRevision>("watch_permissions", {}, null, signal)
    return {
      async wait() {
        const change = await bridge.call<PermissionRevision>("watch_permissions", { after: seen.revision }, null, signal)
        const screenRecordingChanged = (change.screenRecordingRevision ?? 0) > (seen.screenRecordingRevision ?? 0)
        seen = change
        return screenRecordingChanged
      },
      close,
    }
  } catch (error) {
    close()
    throw error
  }
}

function needsPermission(report: PermissionReport, id: StepID): boolean {
  return id === "accessibility" ? !report.axTrusted : !report.screenRecordingAvailable
}

function shouldRequestAfterChange(step: SetupStep, before: PermissionReport, after: PermissionReport, screenRecordingChanged: boolean): boolean {
  const previous = before.permissionEntries?.[step.id]
  const current = after.permissionEntries?.[step.id]
  if (current === "listed" || current === "stale") return false
  if (current === "unlisted" && previous !== "unlisted") return true
  if (step.id !== "screen_recording") return false
  // Removing a stale Screen Recording row can leave the preflight result unchanged.
  if (screenRecordingChanged && (step.replacement || previous === "listed")) return true
  // Older helpers may only report that macOS's shared Screen Recording grant disappeared.
  return step.replacement === "required" &&
    before.screenRecordingGranted === true && after.screenRecordingGranted === false
}

export interface GuideOptions {
  report: PermissionReport
  notify: (text: string) => Promise<void> | void
  signal?: AbortSignal
  check?: (signal: AbortSignal) => Promise<PermissionReport>
  request?: (kind: StepID, signal: AbortSignal) => Promise<void>
  openPage?: (step: SetupStep) => void | Promise<void>
  watch?: (signal: AbortSignal) => Promise<PermissionWatch>
}

/** Check permissions in fresh helpers so a grant that requires a restart can take effect. */
export async function guideSetup(options: GuideOptions): Promise<PermissionReport> {
  const signal = options.signal ?? new AbortController().signal
  const check = options.check ?? readPermissions
  const request = options.request ?? requestPermission
  const open = options.openPage ?? openPage
  let report = options.report
  let replacingLauncher = report.permissionEntries?.accessibility === "stale"
  if (!missingSteps(report).length || signal.aborted) return report

  let watch: PermissionWatch | undefined
  try {
    watch = await (options.watch ?? watchPermissions)(signal)
    // Close the gap between the command's first check and starting the subscription.
    report = await check(signal)
    for (let index = 1; ; index++) {
      replacingLauncher ||= report.permissionEntries?.accessibility === "stale"
      const steps = missingSteps(report, replacingLauncher)
      const [step] = steps
      signal.throwIfAborted()
      if (!step) break
      await options.notify(`${USER_ONLY}\nStep ${index}/${index + steps.length - 1}: ${step.title}. ${step.instructions}`)
      signal.throwIfAborted()
      await open(step)
      signal.throwIfAborted()
      if (step.replacement !== "required") {
        await request(step.id, signal)
        report = await check(signal)
      }

      while (needsPermission(report, step.id)) {
        const previous = report
        const screenRecordingChanged = await watch.wait()
        report = await check(signal)
        signal.throwIfAborted()
        if (!needsPermission(report, step.id) || !shouldRequestAfterChange(step, previous, report, screenRecordingChanged)) continue
        await options.notify(`${USER_ONLY}\nRequesting ${step.title} for the current launcher. When "${holderName(step.holder)}" appears, turn on its switch.`)
        signal.throwIfAborted()
        await request(step.id, signal)
        report = await check(signal)
      }
      signal.throwIfAborted()
      await options.notify(`${step.title}: done.`)
    }
    await options.notify("All permissions are working. Computer use is ready. You can close System Settings now.")
  } catch (error) {
    if (!signal.aborted) throw error
  } finally {
    watch?.close()
  }
  return report
}
