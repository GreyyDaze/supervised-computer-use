import { spawnSync } from "node:child_process"
import path from "node:path"
import { NativeBridge } from "./bridge.ts"

/**
 * Guided macOS permission setup.
 *
 * Every real task needs Accessibility (clicks, typing, AX tree) and Screen Recording
 * (screenshots). macOS checks the program that runs the helper, which is not always the
 * terminal the user sees (OpenCode 2.4+ runs tools in a launchd background service).
 * This module finds what is missing, opens the exact System Settings page for each item
 * one at a time, and waits until it is on. It never flips a switch: macOS requires a person.
 */

export interface PermissionReport {
  axTrusted: boolean
  /** A real capture works. */
  screenRecordingAvailable: boolean
  /** What macOS reports as granted (may be true while capture is still blocked). */
  screenRecordingGranted?: boolean
  /** The program macOS checks: an .app bundle or a bare executable. */
  permissionHolder?: string
}

export type StepID = "accessibility" | "screen_recording"

export interface SetupStep {
  id: StepID
  title: string
  settingsUrl: string
  holder: string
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
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screen_recording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
}

function holderLabel(holder: string): string {
  if (holder.endsWith(".app")) return path.basename(holder, ".app")
  return holder
}

/** True when the holder is OpenCode's background service binary rather than a terminal app. */
export function isOpencodeService(holder: string | undefined): boolean {
  return !!holder && !holder.endsWith(".app") && path.basename(holder) === "opencode"
}

/** The missing permissions, in the order the user should fix them. */
export function missingSteps(report: PermissionReport): SetupStep[] {
  const holder = report.permissionHolder ?? "Supervised Computer Use"
  const name = holderName(holder)
  const isApp = holder.endsWith(".app")
  const steps: SetupStep[] = []
  if (!report.axTrusted) {
    steps.push({
      id: "accessibility",
      title: "Accessibility (clicks and typing)",
      settingsUrl: SETTINGS_URLS.accessibility,
      holder,
      instructions: `In Privacy & Security > Accessibility, turn on the switch next to "${name}".`,
    })
  }
  if (!report.screenRecordingAvailable) {
    const blocked = report.screenRecordingGranted === true
    steps.push({
      id: "screen_recording",
      title: "Screen Recording (screenshots)",
      settingsUrl: SETTINGS_URLS.screen_recording,
      holder,
      instructions: blocked
        ? `macOS lists "${name}" as allowed but still blocks screenshots. In Privacy & Security > Screen & System Audio Recording, switch "${name}" off and on again.`
        : `In Privacy & Security > Screen & System Audio Recording, turn on the switch next to "${name}".` +
          (isApp
            ? ` Then ${name} must restart before macOS applies it: choose "Quit & Reopen", start opencode again and run /computer-use check. Your session is kept.`
            : ""),
    })
  }
  return steps
}

/** One-message summary of what is missing and what happens next. No file paths: users never need them. */
export function describe(report: PermissionReport, steps = missingSteps(report)): string {
  if (steps.length === 0) return "Permissions OK: Accessibility and Screen Recording are both working."
  const name = holderName(report.permissionHolder ?? "Supervised Computer Use")
  return [
    USER_ONLY,
    `Computer use needs ${steps.length === 1 ? "one macOS permission" : "two macOS permissions"} for "${name}": ${steps.map((step) => step.title).join(", ")}.`,
    `For each one, macOS shows a prompt: click "Open System Settings", then turn on the switch next to "${name}". Only you can do this. I wait, then go to the next one.`,
  ].join("\n")
}

export async function readPermissions(bridge = new NativeBridge()): Promise<PermissionReport> {
  try {
    return await bridge.call<PermissionReport>("permissions", {}, 10_000)
  } finally {
    bridge.close()
  }
}

/** Short name of the app to switch on, as System Settings lists it. */
export function holderName(holder: string): string {
  return holder.endsWith(".app") ? path.basename(holder, ".app") : path.basename(holder)
}

/** Text for the on-screen notification. */
export function notificationText(step: SetupStep): { title: string; message: string } {
  return {
    title: `Computer use: ${step.title}`,
    message: `Click "Open System Settings" in the macOS prompt, then turn on the switch next to "${holderName(step.holder)}".`,
  }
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

async function defaultRequest(kind: StepID): Promise<unknown> {
  const bridge = new NativeBridge()
  try {
    return await bridge.call("request_permission", { kind }, 10_000)
  } finally {
    bridge.close()
  }
}

/**
 * First move for a step: ask macOS to show its own prompt for the right app (it also adds
 * the app to the list; it grants nothing). The user opens System Settings from that prompt.
 * A notification names the app to switch on.
 */
export async function promptStep(
  step: SetupStep,
  run: Run = defaultRun,
  request: (kind: StepID) => Promise<unknown> = defaultRequest,
): Promise<void> {
  await request(step.id).catch(() => undefined)
  const note = notificationText(step)
  showNotification(note.title, note.message, run)
}

/**
 * Fallback when the step is still missing after a while: macOS shows its prompt only once per
 * app, so if it was closed or denied, open the settings page ourselves (and, for a bare
 * program, show it in Finder so it can be dragged into the list).
 */
export function openPage(step: SetupStep, run: Run = defaultRun): void {
  run("open", [step.settingsUrl])
  if (!step.holder.endsWith(".app") && path.isAbsolute(step.holder)) run("open", ["-R", step.holder])
}

export interface GuideOptions {
  check: () => Promise<PermissionReport>
  notify: (text: string) => Promise<void> | void
  prompt?: (step: SetupStep) => void | Promise<void>
  openPage?: (step: SetupStep) => void | Promise<void>
  sleep?: (ms: number) => Promise<void>
  intervalMs?: number
  /** Open the settings page ourselves if the step is still missing after this long. */
  fallbackMs?: number
  /** Per step. */
  timeoutMs?: number
  /** True once the user stopped setup (e.g. /computer-use off): the guide ends quietly. */
  cancelled?: () => boolean
}

/**
 * Walks the user through each missing permission, one at a time:
 * open its page, poll until it works (or time out), then move on.
 */
export async function guideSetup(options: GuideOptions): Promise<PermissionReport> {
  const prompt = options.prompt ?? ((step) => promptStep(step))
  const fallback = options.openPage ?? ((step) => openPage(step))
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const interval = options.intervalMs ?? 2_000
  const fallbackAfter = options.fallbackMs ?? 20_000
  const timeout = options.timeoutMs ?? 180_000

  const cancelled = options.cancelled ?? (() => false)
  let report = await options.check()
  const total = missingSteps(report).length
  let index = 0
  for (;;) {
    const step = missingSteps(report)[0]
    if (!step) break
    if (cancelled()) return report
    index++
    const name = holderName(step.holder)
    await options.notify(
      `${USER_ONLY}\nStep ${index}/${total}: ${step.title}. Click "Open System Settings" in the macOS prompt, then ${step.instructions.replace(/^In /, "in ")} To stop setup, run /computer-use off.`,
    )
    await prompt(step)
    let waited = 0
    let pageOpened = false
    while (missingSteps(report).some((item) => item.id === step.id) && waited < timeout) {
      if (cancelled()) return report
      await sleep(interval)
      waited += interval
      report = await options.check()
      if (cancelled()) return report
      if (!pageOpened && waited >= fallbackAfter && missingSteps(report).some((item) => item.id === step.id)) {
        pageOpened = true
        const drag = step.holder.endsWith(".app")
          ? ""
          : ` If "${name}" is not in the list, drag it in from the Finder window that just opened.`
        await options.notify(
          `${USER_ONLY}\nStill not on, so I opened the page for you. ${step.instructions}${drag} ` +
            `If "${name}" is already switched on there, that entry belongs to an older version (macOS ties it to the exact build): ` +
            `select it, click the minus (−) button to remove it, then run /computer-use check to add the current one.`,
        )
        await fallback(step)
      }
    }
    if (missingSteps(report).some((item) => item.id === step.id)) {
      await options.notify(
        step.holder.endsWith(".app")
          ? `${USER_ONLY}\n${step.title} is still not working. If you just switched it on, quit and reopen ${holderLabel(step.holder)}, start opencode again and run /computer-use check. Your session is kept.`
          : `${USER_ONLY}\n${step.title} is still not working. If "${name}" is already switched on, remove it with the minus (−) button (it is from an older version), then run /computer-use check.`,
      )
      return report
    }
    await options.notify(`${step.title}: done.`)
  }
  if (total > 0) await options.notify("All permissions are working. Computer use is ready. You can close System Settings now.")
  return report
}
