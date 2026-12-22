#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { AsyncLocalStorage } from "node:async_hooks"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { z } from "zod"
import { NativeBridge } from "./bridge.ts"
import {
  actionSignature,
  axSignature,
  currentApp,
  findBlockingNegative,
  hash,
  recordNegative,
  scrubParams,
  setObservation,
  type AppRef,
} from "../memory/index.ts"
import { SessionBudget, StepBudget, Watchdog, sleep, validateSteps } from "./limits.ts"
import {
  APP_METHODS,
  INPUT_METHODS,
  PROTECTED_SETTINGS_MESSAGE,
  SETTINGS_BUNDLE,
  SIDE_EFFECT_METHODS,
  WINDOW_INPUT_METHODS,
  appMatches,
  appsToHide,
  auditCore,
  browserHandoff,
  decide,
  findingsText,
  hasRedacted,
  isGated,
  isProtectedSettingsPane,
  isSystemSettings,
  loadPolicy,
  readCoreAudit,
  redactParams,
  safeOutputPath,
  scanText,
  sessionKey,
  type AppInfo,
  type Policy,
} from "./security.ts"
import { auditDecision, budgetFor, expectItemClarification, grantAccess, markTaskReleased, revokeSession } from "../policy/index.ts"
import {
  HIDDEN,
  editAnchor,
  maskSecrets,
  readAllowed,
  inputAllowed,
  isListItem,
  itemAllowed,
  itemLabel,
  listItems,
  matchesItemName,
  namesTarget,
  parents,
  shieldContent,
  shieldMatches,
  observationSummary,
  shieldOcr,
  shieldResult,
  shieldWindowTitle,
  hasTableStructure,
  skeletonNodes,
  tableMatches,
  taskScope,
  type Scope,
} from "./shield.ts"
import { askHuman, decideAction, loadMode, type GateDecision, type GateInput, type GateTarget } from "./gate.ts"
import { actionableError } from "./errors.ts"
import { registerMemoryTools } from "./memory-tools.ts"
import { createWindowTools, windowIdSchema, type WindowTarget } from "./window-tools.ts"
import { registerVisualTools } from "./visual-tools.ts"
import { registerRecordingTools } from "./recording-tools.ts"
import type { ExpectedItem } from "./context.ts"
import { indexRefs, type AXNode, type RefInfo } from "./accessibility-index.ts"
import { diffSnapshots, formatTree, snapshotKey, type Snapshot, type TreeNode } from "./screen-state.ts"
import {
  activeSessionKey, beginSession, hiddenAppCount, installSessionLifecycle, isStoppedSession, restoreHiddenApps,
} from "./session-lifecycle.ts"
import {
  DEFAULT_OBSERVE, DEEP_OBSERVE, FEW_ELEMENTS, MAX_CHANGE_LINES, MAX_RAW_STATES, MAX_SNAPSHOTS, MAX_STATE_APPS,
  MAX_STATE_REFS, MAX_TYPED_TEXTS, MAX_WAIT_MS, READ_CHUNK, SETTLE_MS, UNNAMED_FOR_PICTURE,
} from "./constants.ts"

const bridge = new NativeBridge()
type CheckStatus = "verified" | "failed" | "unknown"
const server = new McpServer({ name: "computer-use-core", version: "0.1.1" })
/** A smaller tool set, opt-in with COMPUTER_USE_TOOLS=core. By default every tool is listed:
 *  hiding tools did not reduce the agent's searches and removed useful paths (measured on B1/B2). */
export const CORE_TOOLS = new Set([
  "computer_launch_app", "computer_open_item", "computer_observe", "computer_press", "computer_click_ref", "computer_ax_action",
  "computer_type", "computer_key", "computer_scroll", "computer_find_text", "computer_click_text",
  "computer_grid", "computer_click_cell", "computer_expect", "computer_read_text", "computer_wait_for_window",
  "computer_batch", "computer_status", "computer_reset", "computer_handoff_browser",
  "computer_list_windows", "computer_list_displays", "computer_window_action", "computer_set_window_bounds", "computer_place_window",
  "computer_focus", "computer_edit_text", "computer_finish_task",
])
const ALL_TOOLS = process.env.COMPUTER_USE_TOOLS !== "core"
// One choke point: every tool result passes the secret filter on its way to the model.
{
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown
  ;(server as unknown as { registerTool: (...args: any[]) => unknown }).registerTool = (
    name: unknown,
    config: unknown,
    handler: (...args: unknown[]) => unknown,
  ) => {
    if (!ALL_TOOLS && !CORE_TOOLS.has(String(name))) return undefined
    return register(name, config, async (...args: unknown[]) => shieldContent(await handler(...args)))
  }
}
/** What the user's own request allows the model to read (src/core/shield.ts). */
function currentScope(): Scope {
  const policy = loadPolicy()
  return taskScope(policy.task, policy.targets, policy.clarifiedTargets)
}
/** Text the agent typed itself this session: checks against it reveal nothing new. */
const typedTexts = new Set<string>()
/** Raw trees by stateId, for target checks and scoped reads. Never sent to the model. */
const rawStates = new Map<string, TreeNode[]>()
function typedByAgent(needle: string | undefined): boolean {
  const lower = needle?.toLowerCase().trim()
  return !!lower && [...typedTexts].some((typed) => typed.includes(lower))
}

function limitsFor(budget: ReturnType<typeof budgetFor>) {
  return budget ? { steps: budget.steps, time: budget.seconds * 1000 } : { steps: Infinity, time: Infinity }
}
const startingLimits = limitsFor(budgetFor())
const sessionBudget = new SessionBudget(startingLimits.steps, startingLimits.time)
/** Inside a wait tool, its polls are free: the wait itself was charged once. */
const insideWait = new AsyncLocalStorage<true>()
const modelScreenshot = new AsyncLocalStorage<true>()
const watchdog = new Watchdog()
const failedOpens = new Map<string, { screen?: string; selection: string; reason: SelectionError }>()
const taskOpenedWindows = new Map<number, { pid: number; title: string; closed?: boolean }>()
let activePreview: { pid: number; name: string; windowId: number; fileURL?: string } | undefined
/** Which task the budget belongs to. A new task (a new user message, a new approval with a task,
 *  or the user's reset command) changes it, and only then does a new budget start. The model
 *  cannot change it: no tool of its own writes the task file. */
let budgetKey: string | undefined
function chargeStep(): void {
  const policy = loadPolicy()
  const key = `${policy.sessionID ?? ""}|${policy.taskAt ?? ""}`
  if (key !== budgetKey) {
    if (budgetKey !== undefined) auditCore({ kind: "new_budget", sessionID: policy.sessionID })
    budgetKey = key
    const limits = limitsFor(budgetFor(policy.sessionID))
    sessionBudget.configure(limits.steps, limits.time)
    sessionBudget.reset()
    watchdog.reset()
    failedOpens.clear()
    taskOpenedWindows.clear()
    activePreview = undefined
  }
  sessionBudget.check()
}
/** Time spent waiting for the user's answer: not charged to the budget. */
let humanWaitMs = 0
async function timedAskHuman(...args: Parameters<typeof askHuman>): ReturnType<typeof askHuman> {
  const started = Date.now()
  try {
    return await askHuman(...args)
  } finally {
    humanWaitMs += Date.now() - started
  }
}
/** Charge one step for a wait tool, then run its polls without charging each one. Its whole
 *  run time counts as computer time. */
async function asOneStep<T>(run: () => Promise<T>): Promise<T> {
  chargeStep()
  const started = Date.now()
  const humanBefore = humanWaitMs
  try {
    return await insideWait.run(true, run)
  } finally {
    sessionBudget.addTime(Date.now() - started - (humanWaitMs - humanBefore))
  }
}
let lastAction: { method: string; params: Record<string, unknown> } | undefined

// stateId -> pid of the app the AX snapshot belongs to. AX actions act on that
// app directly, whatever is frontmost, so the gate must check it.
const stateApps = new Map<string, number>()
/** Role and visible text of each ref in recent observations (for the protected-settings check). */
const stateRefs = new Map<string, Map<string, RefInfo>>()

function refTarget(params: Record<string, unknown>): RefInfo | undefined {
  const stateId = typeof params.stateId === "string" ? params.stateId : lastStateId
  const ref = typeof params.ref === "string" ? params.ref : undefined
  return stateId && ref ? stateRefs.get(stateId)?.get(ref) : undefined
}
let lastStateId: string | undefined

function pidParam(params: Record<string, unknown>, key: string): number | undefined {
  const value = params[key]
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined
}

async function appForPid(pid: number): Promise<AppInfo> {
  const list = await bridge.call<{ apps: Array<{ pid: number; name: string; bundleId?: string }> }>(
    "list_apps",
  )
  const match = list.apps.find((app) => app.pid === pid)
  return match ? { name: match.name, bundleId: match.bundleId } : { name: `pid-${pid}` }
}

type RunningApp = AppInfo & { pid: number }

/**
 * System Settings' open page: window title, page heading and the selected sidebar row, joined.
 * A sub-page (e.g. "Camera") is caught by its sidebar row ("Privacy & Security"). Undefined when
 * nothing can be read (the gate then fails closed).
 */
async function settingsPage(): Promise<string | undefined> {
  try {
    const list = await bridge.call<{ apps: Array<{ pid: number; bundleId?: string }> }>("list_apps")
    const app = list.apps.find((item) => item.bundleId?.toLowerCase() === SETTINGS_BUNDLE)
    if (!app) return undefined
    const result = await bridge.call<{ title?: string | null }>("window_title", { pid: app.pid })
    const page = await settingsPageParts(app.pid)
    const parts = [result.title, page.heading, page.selected].filter((part): part is string => !!part?.trim())
    return parts.length ? [...new Set(parts)].join(" / ") : undefined
  } catch {
    return undefined
  }
}

/** Heading (first text outside the sidebar) and selected sidebar row, read with a scratch AX
 *  store so the agent's own refs stay valid. */
async function settingsPageParts(pid: number): Promise<{ heading?: string; selected?: string }> {
  const state = await bridge.call<{ nodes?: AXNode[] }>("get_app_state", { pid, maxDepth: 14, maxNodes: 800, scratch: true })
  const nodes = state.nodes ?? []
  const refs = indexRefs(nodes)
  const heading = nodes.find((node) => node.role === "AXStaticText" && (node.value ?? node.title)?.trim() && !refs.get(node.ref ?? "")?.inSidebar)
  const selected = nodes.find((node) => node.selected && refs.get(node.ref ?? "")?.inSidebar)
  return {
    heading: (heading?.value ?? heading?.title)?.trim() || undefined,
    selected: selected ? refs.get(selected.ref ?? "")?.text?.trim() || undefined : undefined,
  }
}

/** First text in System Settings' content area (not the sidebar): the page heading. */
export async function settingsPageHeading(pid: number): Promise<string | undefined> {
  const state = await bridge.call<{ nodes?: Array<{ ref?: string; role?: string; value?: string; title?: string; children?: string[] }> }>(
    "get_app_state",
    { pid, maxDepth: 14, maxNodes: 800, scratch: true },
  )
  const nodes = state.nodes ?? []
  const parent = new Map<string, { role?: string; ref?: string }>()
  for (const node of nodes) for (const child of node.children ?? []) parent.set(child, node)
  const inSidebar = (ref: string | undefined) => {
    for (let up = ref ? parent.get(ref) : undefined; up; up = up.ref ? parent.get(up.ref) : undefined) {
      if (up.role === "AXOutline") return true
    }
    return false
  }
  // Text items come out in top-to-bottom order, so the first one is the heading.
  const heading = nodes.find(
    (node) => node.role === "AXStaticText" && (node.value ?? node.title)?.trim() && !inSidebar(node.ref),
  )
  return (heading?.value ?? heading?.title)?.trim() || undefined
}

async function frontmostApp(): Promise<AppInfo> {
  const front = await bridge.call<{ name: string; bundleId?: string }>("frontmost_app")
  return { name: front.name, bundleId: front.bundleId }
}

function stateOwner(params: Record<string, unknown>): number | undefined {
  const stateId = typeof params.stateId === "string" ? params.stateId : lastStateId
  return stateId ? stateApps.get(stateId) : undefined
}

const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/
/** A bundle id gets its app's real name, so an approval by name ("System Settings") matches
 *  a launch by bundle id ("com.apple.systempreferences"). Anything else is taken as a name. */
async function appForIdentifier(identifier: string): Promise<AppInfo> {
  if (!BUNDLE_ID.test(identifier)) return { name: identifier }
  const name = await new Promise<string | undefined>((resolve) => {
    execFile(
      "/usr/bin/mdfind",
      [`kMDItemCFBundleIdentifier == '${identifier}'`],
      { timeout: 3000 },
      (error, stdout) => {
        const path = error ? undefined : stdout.split("\n").find((line) => line.endsWith(".app"))
        resolve(path?.split("/").pop()?.replace(/\.app$/, ""))
      },
    )
  })
  return { name: name ?? identifier, bundleId: identifier }
}

/** Every app a call can reach. The last entry is the one that receives global input. */
async function targetsFor(method: string, params: Record<string, unknown>): Promise<AppInfo[]> {
  const targetPID = pidParam(params, "targetPID")
  // Input goes only to the explicitly targeted process or the last observed one.
  // An arbitrary frontmost app must never receive keystrokes.
  const inputTarget = async (): Promise<AppInfo[]> => {
    const app = targetPID
      ? await appForPid(targetPID)
      : lastObservedPid
        ? await appForPid(lastObservedPid)
        : undefined
    return app ? [app] : []
  }
  switch (method) {
    case "ax_action":
    case "focus_element":
    case "edit_text": {
      const owner = stateOwner(params)
      return owner ? [await appForPid(owner)] : []
    }
    case "click_ref": {
      const owner = stateOwner(params)
      return owner ? [await appForPid(owner), ...(await inputTarget())] : []
    }
    case "click":
    case "drag": {
      // A screenshot frame has no app of its own. Hit-test the planned point so the gate
      // checks the app the click actually reaches, instead of an arbitrary observed app.
      if (pidParam(params, "targetPID")) return await inputTarget()
      const info = await bridge.call<ElementInfo>("element_at_point", {
        frameId: params.frameId,
        x: method === "drag" ? params.x1 : params.x,
        y: method === "drag" ? params.y1 : params.y,
      }).catch(() => undefined)
      if (info && info.found !== false && typeof info.pid === "number" && info.pid > 0) return [await appForPid(info.pid)]
      return await inputTarget()
    }
    case "launch_app":
      return typeof params.identifier === "string" ? [await appForIdentifier(params.identifier)] : []
    case "open_item_in_app": {
      const owner = stateOwner(params)
      const apps = owner ? [await appForPid(owner)] : []
      const identifier = typeof params.appName === "string" ? params.appName
        : params.mode === "edit" ? "TextEdit" : undefined
      if (identifier && params.mode !== "preview") apps.push(await appForIdentifier(identifier))
      return apps
    }
    case "activate_app": {
      const pid = pidParam(params, "pid")
      return pid ? [await appForPid(pid)] : []
    }
    default:
      return INPUT_METHODS.has(method) ? await inputTarget() : []
  }
}

// ---------------------------------------------------------------------------
// Session lifecycle: see ./session-lifecycle.ts (installed at the bottom).
// ---------------------------------------------------------------------------
installSessionLifecycle(bridge)

/** A ref call without a stateId uses the latest observation (actions report a fresh one). */
const REF_METHODS = new Set(["click_ref", "ax_action", "edit_text", "element_text", "scroll_to_visible", "focus_element", "open_item_in_app"])
function withLatestState(method: string, params: Record<string, unknown>): Record<string, unknown> {
  if (!REF_METHODS.has(method) || typeof params.stateId === "string") return params
  if (typeof params.ref !== "string" || !params.ref) {
    throw new Error("Missing ref. Press a control by its name with computer_press, or use a ref (e.g. e12) from the latest screen.")
  }
  if (!lastStateId) throw new Error("Nothing observed yet. Call computer_launch_app or computer_observe first.")
  return { ...params, stateId: lastStateId }
}

/** Recording paths are confined to temp or the data folder. */
function confinePaths(method: string, params: Record<string, unknown>): Record<string, unknown> {
  if (method === "record_start") {
    return { ...params, directory: safeOutputPath(String(params.directory ?? "/tmp/computer-use-frames")) }
  }
  if (method === "record_render") {
    return { ...params, output: safeOutputPath(String(params.output ?? "/tmp/computer-use-session.mp4")) }
  }
  return params
}

/** Every native call goes through the budget, stuck detector, policy gate,
 *  and dry-run switch before reaching the helper. Fails closed: with no
 *  approved session, no gated call runs. */
/**
 * Roles that have no real press action in most apps: AXPress on them returns "ok" and does
 * nothing (seen on System Settings' sidebar text), or fails. Pressing one clicks its center instead.
 */
const CLICK_INSTEAD_OF_PRESS = new Set(["AXStaticText", "AXCell", "AXGroup", "AXImage", "AXRow", "AXOutlineRow", "AXLayoutItem"])

function isPress(params: Record<string, unknown>): boolean {
  return typeof params.action === "string" && /^(ax)?press$/i.test(params.action)
}



async function guardedCall<T>(method: string, rawParams: Record<string, unknown> = {}, expected?: ExpectedItem): Promise<T> {
  if (method !== "ax_action" || !isPress(rawParams)) return guardedCallOnce<T>(method, rawParams, expected)
  // General fallback for any app: a press that cannot work becomes a real click on the element.
  const clickInstead = async (why: string) => {
    const owner = stateOwner(rawParams)
    const result = await guardedCallOnce<Record<string, unknown>>("click_ref", {
      stateId: rawParams.stateId,
      ref: rawParams.ref,
      ...(owner ? { targetPID: owner } : {}),
    })
    return { ...result, pressedBy: "click", why } as T
  }
  const role = refTarget(rawParams)?.role
  if (role && CLICK_INSTEAD_OF_PRESS.has(role)) return clickInstead(`${role} has no press action`)
  try {
    return await guardedCallOnce<T>(method, rawParams)
  } catch (error) {
    if (/AX press failed/i.test(error instanceof Error ? error.message : String(error))) {
      return clickInstead("AX press failed")
    }
    throw error
  }
}

/** Pointer input sent to a process in the background (targetPID) is ignored by some controls,
 *  such as the System Settings colour swatches. When that process is already in front, a normal
 *  click reaches the same app, so send that instead. */
const POINTER_METHODS = new Set(["click", "click_ref", "drag", "scroll"])
async function clickInFrontWhenPossible(
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const targetPID = pidParam(params, "targetPID")
  if (!targetPID || !POINTER_METHODS.has(method)) return params
  const front = await bridge.call<{ pid?: number }>("frontmost_app")
  if (front.pid !== targetPID) return params
  const { targetPID: _dropped, ...rest } = params
  return rest
}

/** The budget counts only the time computer tools run, not the model's thinking. */
async function guardedCallOnce<T>(
  method: string, rawParams: Record<string, unknown> = {}, expected?: ExpectedItem, signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted()
  // While the human answers a dialog or types a secret, nothing runs: no input, no screenshots.
  if (humanBusy) {
    throw new Error(`Paused: ${humanBusy}. Wait for your previous call to return; do not take screenshots or act meanwhile.`)
  }
  if (insideWait.getStore()) return guardedCallInner<T>(method, rawParams, expected, signal)
  chargeStep()
  const started = Date.now()
  const humanBefore = humanWaitMs
  try {
    return await guardedCallInner<T>(method, rawParams, expected, signal)
  } finally {
    sessionBudget.addTime(Date.now() - started - (humanWaitMs - humanBefore))
  }
}

function requireCurrentTask(policy: Policy): void {
  const current = loadPolicy()
  if (sessionKey(current) !== sessionKey(policy) || current.taskReleased || current.taskAt !== policy.taskAt || current.taskTurn !== policy.taskTurn) {
    throw new Error("Screen control or the task changed. This action was not sent.")
  }
}

async function guardedCallInner<T>(
  method: string, rawParams: Record<string, unknown>, expected?: ExpectedItem, signal?: AbortSignal,
): Promise<T> {
  if (watchdog.blocks(actionSignature(method, rawParams))) {
    throw new Error(
      "Stuck detected: the same action on the same target failed three times in a row. Try a different element or way, or stop and report progress. computer_reset clears this check.",
    )
  }

  const params = await clickInFrontWhenPossible(method, confinePaths(method, withLatestState(method, rawParams)))
  if (REF_METHODS.has(method) && params.stateId !== lastStateId) {
    throw new Error("Stale state. Call computer_observe and use a fresh ref.")
  }
  const policy = loadPolicy()
  const windowInput = WINDOW_INPUT_METHODS.has(method)
  let windowTarget: WindowTarget | undefined
  let inputApp: AppInfo | undefined
  let typingInList = false
  let anchor: ReturnType<typeof editAnchor>
  if (isGated(method)) {
    if (policy.taskReleased) throw new Error("Screen control was released for this task. Wait for a new user message.")
    if (windowInput && policy.grants.length) {
      windowTarget = await windowTools.resolveWindowTarget(params.windowId, policy, method === "window_action" && params.action === "close")
      const expectedWindow = params.expectedWindow as { pid: number; title: string } | undefined
      if (expectedWindow && (windowTarget.pid !== expectedWindow.pid || windowTarget.title !== expectedWindow.title)) {
        throw new Error("The helper window changed since it was opened. Check the current window list.")
      }
    }
    const targets = windowInput ? (windowTarget ? [windowTarget.app] : []) : await targetsFor(method, params)
    const access = windowTarget?.oneWindowClose ? { grants: [windowTools.oneWindowCloseGrant(windowTarget.app)] } : policy
    const decision = decide(method, params, targets, access)
    if (!decision.ok) {
      auditCore({
        kind: "deny",
        reason: decision.reason,
        method,
        sessionID: policy.sessionID,
        targets: targets.map((target) => target.name),
      })
      throw new Error(decision.message)
    }
    inputApp = targets.at(-1)
    if (windowInput && !windowTarget?.token) {
      throw new Error("The window could not be verified. Select a current window from computer_list_windows.")
    }
    if (method === "edit_text") {
      anchor = editAnchor(rawStates.get(String(params.stateId)), String(params.ref), taskScope(policy.task, policy.targets, policy.clarifiedTargets))
      if (!anchor) {
        auditCore({ kind: "deny", reason: "edit_outside_task", method, sessionID: policy.sessionID })
        throw new Error("Use a text ref in the specific document named in the user's request.")
      }
    }
    signal?.throwIfAborted()
    const key = sessionKey(policy)
    if (isStoppedSession(key)) {
      throw new Error("stopped_by_user: the user pressed Esc. Ask the user to approve a new session.")
    }
    if (INPUT_METHODS.has(method) || APP_METHODS.has(method)) await beginSession(bridge, policy)
    // Safety gate v2: one decision per input action, from the live screen.
    if (INPUT_METHODS.has(method)) {
      if (method !== "press_key") typingInList = await guardListItems(method, params, policy, inputApp) === true
      const handled = await gateAction(method, params, targets, inputApp, policy, windowTarget)
      if (handled) return handled as T
      // A key can act on a different item if focus moved during a confirmation dialog.
      if (method === "press_key") await guardListItems(method, params, policy, inputApp, expected)
      if (windowTarget && isSystemSettings(windowTarget.app) && isProtectedSettingsPane(await settingsPage())) {
        throw new Error(PROTECTED_SETTINGS_MESSAGE)
      }
    }
    requireCurrentTask(policy)
  }
  // Who approved the app this call reaches, for the audit receipt.
  const approvedVia = windowTarget?.oneWindowClose ? "one_window_confirmation" : inputApp
    ? policy.grants.find((grant) => appMatches(grant.app, inputApp as AppInfo))?.approvedVia
    : undefined

  // Only a named target is the same thing next time. Keys (return, tab), typed text, refs (new on
  // every screen) and positions are not, so one failure must not block them for days.
  if (INPUT_METHODS.has(method) && inputApp && typeof params.label === "string" && params.label.trim()) {
    const blocked = findBlockingNegative({
      app: inputApp.name,
      signature: actionSignature(method, params),
    })
    if (blocked) {
      auditCore({ kind: "deny", reason: "negative_memory", front: inputApp.name, method, signature: blocked.signature })
      throw new Error(
        `Memory says this target failed before (${blocked.reason}). Use a different label or ref from computer_recall.`,
      )
    }
  }

  // Typing goes only to the item the task names (open/edit/read tasks). Typing the item's own
  // name, to search for it, is allowed.
  const typed =
    method === "type_text" ? params.text : method === "ax_action" && params.action === "set_value" ? params.value : undefined
  if (typeof typed === "string") {
    const scope = currentScope()
    const searching = namesTarget(typed, scope)
    const creatingListItem = typingInList && /\b(add|create|make|write|draft|compose|insert|fill)\b/i.test(policy.task ?? "")
    const stateId = typeof params.stateId === "string" ? params.stateId : lastStateId
    const allowed = searching || creatingListItem ? ({ ok: true } as const) : inputAllowed(stateId ? rawStates.get(stateId) : undefined, scope)
    if (!allowed.ok) {
      auditCore({ kind: "deny", reason: "outside_task_target", method, sessionID: policy.sessionID })
      throw new Error(allowed.reason)
    }
  }

  if (policy.dryRun && SIDE_EFFECT_METHODS.has(method)) {
    auditCore({
      kind: "dry_run",
      method,
      params: redactParams(params),
      app: inputApp?.name,
      sessionID: policy.sessionID,
      approvedVia,
    })
    return { dryRun: true, method, params: redactParams(params) } as T
  }

  try {
    if (windowTarget && humanBusy) throw new Error(`Paused: ${humanBusy}. Wait for the user's response.`)
    signal?.throwIfAborted()
    let nativeParams = params
    if (windowTarget) {
      nativeParams = { ...params, windowToken: windowTarget.token, requireFocusedWindow: isSystemSettings(windowTarget.app) }
      // Window changes can move, hide, or remove the elements and frames we last observed.
      clearWorkingState()
    } else if (method === "edit_text") {
      nativeParams = { ...params, anchor }
    } else if (method === "press_key" || method === "open_item_in_app") {
      const { expectedItem: _untrusted, ...verifiedParams } = params
      nativeParams = expected ? { ...verifiedParams, expectedItem: expected } : verifiedParams
    }
    const capture = method === "capture_display" || method === "capture_window" || method === "get_app_state" && params.includeScreenshot === true
    const result = capture ? await captureWithTextPolicy<T>(method, nativeParams, policy) : await bridge.call<T>(method, nativeParams)
    if (method === "get_app_state" && params.scratch !== true) {
      const stateId = (result as { stateId?: unknown }).stateId
      const pid = pidParam(params, "pid")
      if (typeof stateId === "string" && pid) {
        stateApps.set(stateId, pid)
        lastStateId = stateId
        if (stateApps.size > MAX_STATE_APPS) stateApps.delete(stateApps.keys().next().value ?? "")
        const nodes = (result as { nodes?: unknown }).nodes
        if (Array.isArray(nodes)) {
          rawStates.set(stateId, nodes as TreeNode[])
          if (rawStates.size > MAX_RAW_STATES) rawStates.delete(rawStates.keys().next().value ?? "")
          stateRefs.set(stateId, indexRefs(nodes as AXNode[]))
          if (stateRefs.size > MAX_STATE_REFS) stateRefs.delete(stateRefs.keys().next().value ?? "")
        }
      }
    }
    if (INPUT_METHODS.has(method)) {
      lastAction = { method, params: scrubParams(params) }
      if (isFinder(inputApp)) activePreview = undefined
    }
    const observed = result as { outcome?: string; verified?: boolean }
    if (typeof typed === "string" && typed.trim() && observed.verified !== false) {
      typedTexts.add(typed.toLowerCase())
      if (typedTexts.size > MAX_TYPED_TEXTS) typedTexts.delete(typedTexts.values().next().value ?? "")
    }
    const ok = observed.outcome !== "not_applied" && observed.verified !== false && (method !== "edit_text" || observed.verified === true)
    watchdog.record(actionSignature(method, params), ok)
    auditCore({
      kind: "tool",
      method,
      params: redactParams(params),
      app: inputApp?.name,
      sessionID: policy.sessionID,
      approvedVia,
      ...(windowTarget ? { outcome: (result as { outcome?: string }).outcome } : {}),
    })
    return result
  } catch (error) {
    watchdog.record(actionSignature(method, params), false)
    auditCore({ kind: "error", method, message: error instanceof Error ? error.message : String(error) })
    throw error
  }
}

async function captureWithTextPolicy<T>(method: string, params: Record<string, unknown>, _policy: Policy): Promise<T> {
  // Screenshots show normal app content; excluded host windows are still masked by the helper.
  const { screenshotTextScope: _ignored, ...nativeParams } = params
  const { screenshotTextCandidates: _ignoredCandidates, ...result } = await bridge.call<{
    screenshotTextCandidates?: unknown; frame?: { frameId: string }; screenshot?: string
  }>(method, nativeParams)
  return result as T
}

// ---------------------------------------------------------------------------
// Safety gate v2 wiring: gather facts from the helper, decide, ask the human, log the verdict.
// ---------------------------------------------------------------------------

let humanBusy: string | undefined

type ElementInfo = {
  found?: boolean; focused?: boolean; pid?: number; role?: string; subrole?: string; title?: string; description?: string
  placeholder?: string; value?: string; text?: string; enabled?: boolean; ancestors?: string[]; defaultButton?: string
}

function toTarget(info: ElementInfo | undefined): GateTarget | undefined {
  if (!info || info.found === false || info.focused === false || !info.role) return undefined
  // A document's or text area's value is its content, not its label.
  const value = info.role === "AXStaticText" || info.role === "AXButton" ? info.value : undefined
  return {
    role: info.role,
    subrole: info.subrole || undefined,
    text: info.title || info.description || info.placeholder || value || undefined,
    ancestors: info.ancestors,
    enabled: info.enabled,
    defaultButton: info.defaultButton || undefined,
  }
}

function keyParts(combo: string): { key: string; modifiers: string[] } {
  const parts = combo.toLowerCase().split("+").map((part) => part.trim()).filter(Boolean)
  const key = parts.pop() ?? ""
  return { key, modifiers: parts }
}

const ITEM_ERRORS = {
  unnamed_list_item: "The request does not name this item. If an existing item is needed, ask which one to use.",
  selection_unverified: "Could not verify the selected item. Select the intended item before retrying. If the app still cannot verify it, report that blocker.",
  selection_changed: "The selection changed or did not land on the intended item. Select the intended item before retrying.",
  selection_ambiguous: "More than one item is selected. Select just the intended item before retrying.",
  ambiguous_item: "More than one item matches the request. Narrow by the location or filename the user gave; ask which item to use only if it is still unclear.",
}
type SelectionError = "selection_unverified" | "selection_changed" | "selection_ambiguous"
class ItemGuardError extends Error {
  readonly reason: keyof typeof ITEM_ERRORS

  constructor(reason: keyof typeof ITEM_ERRORS, unchanged = false) {
    super(`${reason}: ${unchanged ? "The screen and selection are unchanged since the last failure. " : ""}${ITEM_ERRORS[reason]}`)
    this.reason = reason
  }
}

function refuseItem(reason: keyof typeof ITEM_ERRORS, method: string, policy: Policy): never {
  if (reason === "ambiguous_item" || (reason === "unnamed_list_item" && taskScope(policy.task, policy.targets, policy.clarifiedTargets).targets.length === 0)) {
    expectItemClarification(policy.sessionID, policy.taskAt)
  }
  auditCore({ kind: "deny", reason, method, sessionID: policy.sessionID })
  throw new ItemGuardError(reason)
}

const SELECTION_KEYS = /^(up|down|left|right|home|end|page_?up|page_?down|tab|shift\+tab|escape|esc)$/i
const OPEN_KEYS = /^(cmd|command)\s*\+\s*(o|down)$/i
const isFinder = (app: AppInfo | undefined) => app?.bundleId?.toLowerCase() === "com.apple.finder" || app?.name === "Finder"
const isItemField = (role: string | undefined) => role === "AXTextField" || role === "AXTextArea" || role === "AXComboBox" || role === "AXSearchField"

async function readSelection(pid: number, expected?: ExpectedItem) {
  const result = await bridge.call<{
    focusId?: string
    items?: Array<{ id: string; root: string; nodes: TreeNode[]; matchesRef: boolean }>
    tooMany?: boolean
  }>("selected_items", { pid, stateId: expected?.stateId, ref: expected?.ref })
  return {
    focusId: result.focusId,
    tooMany: result.tooMany,
    items: result.items?.map(({ id, root, nodes, matchesRef }) => ({
      id,
      name: itemLabel(root, new Map(nodes.map((node) => [node.ref, node]))),
      matchesRef,
    })),
  }
}

/** An item may be touched when the task names it, the agent typed it, or it is a new empty text field.
 *  An unlabeled icon, row or cell is not a new item: it is an item we cannot name, so it stays closed. */
function touchAllowed(label: string | undefined, role: string | undefined, scope: Scope): boolean {
  if (label?.trim()) return itemAllowed(label, scope, typedByAgent)
  return isItemField(role)
}

async function guardListItems(method: string, params: Record<string, unknown>, policy: Policy, app?: AppInfo, expected?: ExpectedItem): Promise<true | void> {
  const scope = taskScope(policy.task, policy.targets, policy.clarifiedTargets)
  const refuse = (label: string | undefined) => refuseItem(label?.trim() ? "unnamed_list_item" : "selection_unverified", method, policy)
  if (method === "click_ref" || method === "ax_action" || method === "edit_text") {
    const info = refTarget(params)
    if (method === "ax_action" && params.action === "select_finder_row") {
      if (!isFinder(app) || info?.role !== "AXRow" || !info.inFinderFileList || !namesTarget(info.itemName, scope)) refuse(info?.itemName)
      return
    }
    if (info?.inFinderFileList) {
      if (!namesTarget(info.itemName, scope)) refuse(info.itemName)
    } else if (info && isListItem(info.role, info.ancestors)) {
      const label = info.itemName ?? info.text
      if (!touchAllowed(label, info.role, scope)) refuse(label)
    }
    return
  }
  if (method === "click" || method === "drag") {
    const x = method === "drag" ? params.x1 : params.x
    const y = method === "drag" ? params.y1 : params.y
    const info = await bridge.call<ElementInfo>("element_at_point", { frameId: params.frameId, x, y }).catch(() => undefined)
    // Nothing identified under the pointer: a double-click or drag could open or move an item
    // we cannot name, so only a plain click goes through.
    if (info?.found === false || !info?.role) {
      if (method === "drag" || Number(params.count ?? 1) >= 2) refuse(undefined)
      return
    }
    const label = info.title || info.value || info.description
    if (isListItem(info.role, info.ancestors) && !touchAllowed(label, info.role, scope)) refuse(label)
    return
  }
  if (method === "type_text" || method === "press_key") {
    // App commands (cmd+n, cmd+s) are not item navigation.
    // (Open, cmd+o and cmd+down, acts on the selected item, so it is checked like Return.)
    const key = String(params.key ?? "").trim()
    const opens = OPEN_KEYS.test(key)
    if (method === "press_key" && (/\b(cmd|command|ctrl|control|option|alt)\s*\+/i.test(key) && !opens || SELECTION_KEYS.test(key))) return
    const pid = pidParam(params, "targetPID") ?? lastObservedPid
    const info = await bridge.call<ElementInfo>("focused_element", { pid }).catch(() => undefined)
    const onList = info?.focused !== false && info?.pid === pid && isListItem(info?.role, info?.ancestors)
    const field = isItemField(info?.role)
    if (method === "press_key" && (expected || opens && isFinder(app) || onList && !field)) {
      if (!pid) return refuseItem("selection_unverified", method, policy)
      const selected = await readSelection(pid, expected)
      const items = selected.items ?? []
      if (selected.tooMany || (expected || isFinder(app)) && items.length > 1) {
        refuseItem("selection_ambiguous", method, policy)
      }
      if (expected && selected.items && !items.some((item) => item.matchesRef)) {
        refuseItem("selection_changed", method, policy)
      }
      if (!items.length || items.some((item) => !item.name)) refuseItem("selection_unverified", method, policy)
      if (expected && items[0].name?.normalize("NFC").toLowerCase() !== expected.name.normalize("NFC").toLowerCase()) {
        refuseItem("selection_changed", method, policy)
      }
      if (!items.every((item) => itemAllowed(item.name, scope, typedByAgent))) refuseItem("unnamed_list_item", method, policy)
      return
    }
    if (!onList) return
    // Typing into a new item's field (empty, or the agent's own text) is how items are created.
    const label = info?.value ?? info?.title
    if (!field || !itemAllowed(label, scope, typedByAgent)) refuse(label)
    return true
  }
}

/** Facts for one action. Reads only what this action needs. */
async function gateFacts(
  method: string, params: Record<string, unknown>, targets: AppInfo[], windowTarget?: WindowTarget,
): Promise<Omit<GateInput, "mode">> {
  let target: GateTarget | undefined
  let pid: number | undefined = pidParam(params, "targetPID")
  if (method === "click_ref" || method === "ax_action" || method === "edit_text") {
    const info = refTarget(params)
    const node = method === "edit_text" ? rawStates.get(String(params.stateId))?.find(({ ref }) => ref === params.ref) : undefined
    target = info?.role ? { role: info.role, subrole: info.subrole,
      text: method === "edit_text" ? node?.title ?? String(node?.description ?? "") : info.text,
      ancestors: info.ancestors, enabled: info.enabled } : undefined
    pid ??= stateOwner(params)
  } else if (method === "click" || method === "drag") {
    const x = method === "drag" ? params.x1 : params.x
    const y = method === "drag" ? params.y1 : params.y
    const info = await bridge.call<ElementInfo>("element_at_point", { frameId: params.frameId, x, y }).catch(() => undefined)
    target = toTarget(info)
    pid ??= info?.pid
  } else if (method === "type_text" || method === "press_key") {
    const info = await bridge.call<ElementInfo>("focused_element", { pid: pid ?? lastObservedPid }).catch(() => undefined)
    target = toTarget(info)
    pid ??= info?.pid
  }
  const facts: Omit<GateInput, "mode"> = { method, params, target, oneWindowClose: windowTarget?.oneWindowClose }
  if (targets.some(isSystemSettings)) {
    facts.inSettings = true
    facts.settingsPage = windowTarget && !windowTarget.focusedInApp ? null : (await settingsPage()) ?? null
  }
  if (method === "press_key" && pid) {
    const { key, modifiers } = keyParts(String(params.key ?? ""))
    if (modifiers.length) {
      const menu = await bridge.call<{ hasUndo?: boolean; keyItem?: { title?: string } }>("menu_info", { pid, key, modifiers }).catch(() => undefined)
      facts.keyItem = menu?.keyItem?.title
      facts.hasUndo = menu?.hasUndo
    }
  }
  return { ...facts, ...(pid ? { pid } : {}) } as Omit<GateInput, "mode">
}

function actionText(method: string, params: Record<string, unknown>): string {
  switch (method) {
    case "press_key": return `press ${String(params.key ?? "")}`
    case "type_text": return "type text"
    case "ax_action": return String(params.action ?? "press")
    case "open_item_in_app": return `open ${String(params.name ?? "item")} in ${String(params.appName ?? params.mode ?? "default app")}`
    case "window_action": return `${String(params.action).replaceAll("_", " ")} window ${String(params.windowId)}`
    default: return method.replace("_ref", "")
  }
}

function denyMessage(decision: GateDecision): string {
  if (decision.reason === "secret_edit") return "Refused: targeted edits cannot change password or payment fields."
  if (decision.reason.startsWith("permission") || decision.reason.startsWith("settings_page") || decision.reason.startsWith("opens_permission")) {
    return PROTECTED_SETTINGS_MESSAGE
  }
  return `Refused: "${decision.label ?? "this action"}" buys, pays, trades, signs in or creates an account. ` +
    "Agents never do this. Stop and tell the user; they do it themselves."
}

/**
 * Runs the gate for one input action. Returns a result when the action was handled without
 * running it (the human typed a secret), undefined when it may run, and throws when refused.
 */
async function gateAction(
  method: string,
  params: Record<string, unknown>,
  targets: AppInfo[],
  app: AppInfo | undefined,
  policy: Policy,
  windowTarget?: WindowTarget,
): Promise<Record<string, unknown> | undefined> {
  const mode = loadMode()
  const facts = await gateFacts(method, params, targets, windowTarget)
  let decision = decideAction({ ...facts, mode })
  // Undo is read only when it matters: a commit whose reversibility is still unknown.
  const pid = (facts as { pid?: number }).pid
  if (decision.commitPoint && decision.reversibility === "unknown" && facts.hasUndo === undefined && pid) {
    const menu = await bridge.call<{ hasUndo?: boolean }>("menu_info", { pid }).catch(() => undefined)
    if (menu?.hasUndo !== undefined) decision = decideAction({ ...facts, hasUndo: menu.hasUndo, mode })
  }
  const log = (extra: Record<string, unknown>) =>
    auditCore({
      kind: "verdict", method, mode, app: app?.name, sessionID: policy.sessionID,
      verdict: decision.verdict, reason: decision.reason, category: decision.category, region: decision.region,
      reversibility: decision.reversibility, commitPoint: decision.commitPoint, label: decision.label,
      ...(facts.settingsPage !== undefined ? { page: facts.settingsPage } : {}), ...extra,
    })

  if (decision.verdict === "run") return void log({})
  if (decision.verdict === "deny") {
    log({})
    throw new Error(denyMessage(decision))
  }
  if (policy.dryRun) return void log({ dryRun: "would_" + decision.verdict })

  const where = app?.name ?? "the app"
  if (decision.verdict === "handover") {
    humanBusy = "the user is typing a secret"
    try {
      // Nothing may capture the screen while the human types: stop any recording first.
      const recording = await bridge.call<{ recording?: boolean }>("record_status").catch(() => undefined)
      if (recording?.recording) await bridge.call("record_stop").catch(() => undefined)
      const answer = await timedAskHuman(
        `The agent reached a password or payment field in ${where}. Click into it and type it yourself now, then click Done.\n\nThe agent cannot act or take screenshots until you click Done.`,
        { yes: "Done", no: "Cancel" },
        300,
      )
      log({ human: answer, recordingStopped: !!recording?.recording })
      if (answer !== "allow") throw new Error("The user did not enter the secret. Stop and ask the user how to continue.")
      return { ok: true, typedBy: "user", note: "The user typed the secret themselves. Do not type it; continue with the next step." }
    } finally {
      humanBusy = undefined
    }
  }

  humanBusy = "waiting for the user to allow or deny an action"
  try {
    const caption = windowTarget?.title ?? decision.label
    const label = caption ? ` "${caption}"` : ""
    const answer = await timedAskHuman(
      `The agent wants to ${actionText(method, params)}${label} in ${where}.\n` +
        (windowTarget?.oneWindowClose ? "This only allows closing this window. It does not approve the app.\n" : "") +
        (decision.reversibility === "irreversible" ? "This may not be undoable.\n" : "") +
        "\nAllow this one action?",
      { yes: "Allow", no: "Deny" },
    )
    log({ human: answer })
    if (answer !== "allow") {
      throw new Error(
        `The user ${answer === "timeout" ? "did not answer" : "declined"} this action. Do not try another way to do it; ask the user what to do.`,
      )
    }
    return undefined
  } finally {
    humanBusy = undefined
  }
}

function text(value: unknown) {
  const body = typeof value === "string" ? value : JSON.stringify(value, null, 2)
  return { content: [{ type: "text" as const, text: body }] }
}

function failure(error: unknown) {
  const raw = error instanceof Error ? error.message : String(error)
  const message = actionableError(raw)
  return { content: [{ type: "text" as const, text: `computer-use error: ${message}` }], isError: true as const }
}

async function resolvePid(appName?: string): Promise<number> {
  if (!appName) throw new Error("Provide either `pid` or `appName`.")
  const result = await bridge.call<{ apps: RunningApp[] }>("list_apps")
  const identifier = appName.toLowerCase()
  const matches = result.apps.filter((app) => app.name.toLowerCase() === identifier || app.bundleId?.toLowerCase() === identifier)
  if (matches.length > 1) throw new Error(`More than one app matches ${appName}. Choose its pid from computer_list_apps.`)
  const match = matches[0]
  if (!match) throw new Error(`App not running or not found: ${appName}. Use computer_launch_app with its name or bundle ID if it is closed.`)
  return match.pid
}

// Snapshots let the server verify what changed after an action without
// relying on the model to judge whether it worked.
const snapshots = new Map<string, Snapshot>()

server.registerTool(
  "computer_permissions",
  {
    description:
      "Check whether macOS Accessibility and Screen Recording are available to this process. Call before other computer tools if uncertain.",
    inputSchema: {},
  },
  async () => {
    try {
      return text(await bridge.call("permissions"))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_list_apps",
  {
    description: "List running GUI applications with their pid and bundle id.",
    inputSchema: {},
  },
  async () => {
    try {
      return text(await bridge.call("list_apps"))
    } catch (error) {
      return failure(error)
    }
  },
)

type ObserveOptions = { maxDepth: number; maxNodes: number; includeScreenshot?: boolean; maxDimension?: number }
type Observed = {
  stateId: string
  frontmost: boolean
  tree: string
  summary: string
  findings: ReturnType<typeof scanText>
  view: TreeNode[]
  screenshot?: string
  screenshotTextNotice?: string
  frame?: Record<string, unknown>
}
/** The latest observation of each app and the depth it used, for the change report after actions. */
const latestStateByPid = new Map<number, string>()
let lastObservedPid: number | undefined
const observeOptionsByPid = new Map<number, ObserveOptions>()

function clearWorkingState(pid?: number) {
  if (pid !== undefined) {
    lastObservedPid = pid
    // Focusing the app that was just observed changes nothing in the document, so its refs
    // stay valid. Only another app's screen is dropped.
    if (lastStateId && stateApps.get(lastStateId) === pid) return
    lastStateId = undefined
    return
  }
  lastStateId = undefined
  lastObservedPid = undefined
  latestStateByPid.clear()
}

/** A screenshot helps when the app's structure is missing or controls need a visual cue. */
function describesItsScreen(view: TreeNode[]): boolean {
  return view.filter((node) => node.role && node.role !== "AXGroup" && node.role !== "AXUnknown").length >= FEW_ELEMENTS
}

/** Controls a person tells apart by sight (colour swatches, icon-only buttons): no name at all. */
const CONTROL_ROLES = new Set([
  "AXButton", "AXRadioButton", "AXCheckBox", "AXMenuButton", "AXPopUpButton", "AXColorWell", "AXSegmentedControl", "AXTab",
])
function unnamedControls(view: TreeNode[]): number {
  const named = (value: unknown) => typeof value === "string" && value.trim() !== "" && value !== HIDDEN
  return view.filter(
    (node) => CONTROL_ROLES.has(node.role) && !named(node.title) && !named(node.description) && !named(node.value),
  ).length
}

async function bringForward(pid: number): Promise<boolean> {
  const front = await bridge.call<{ pid?: number }>("frontmost_app").catch(() => undefined)
  if (front?.pid === pid) return true
  const activated = await insideWait.run(true, () => guardedCall<{ focused?: boolean; dryRun?: boolean }>("activate_app", { pid })).catch(() => undefined)
  if (!activated || activated.dryRun || activated.focused === false) return false
  if (activated.focused === true) return true
  // Older or portable providers may not return a verified focus flag.
  return (await bridge.call<{ pid?: number }>("frontmost_app")).pid === pid
}

/** Keys and typing go to the app the agent works in. When the user clicked into another app
 *  (for example the terminal, to answer a question), bring the working app back first. */
async function backToWorkingApp(targetPID?: number): Promise<void> {
  if (targetPID || !lastObservedPid || loadPolicy().dryRun) return
  if (!(await bringForward(lastObservedPid))) throw new Error("The working app did not come to the front. Use computer_focus before typing or pressing a key.")
}

/** No app given: the app observed last, else the app in front. */
async function defaultPid(): Promise<number> {
  if (lastObservedPid) return lastObservedPid
  const front = await bridge.call<{ pid?: number }>("frontmost_app")
  if (!front.pid) throw new Error("No app to observe. Open one with computer_launch_app.")
  return front.pid
}

async function observeApp(pid: number, appName: string | undefined, options: ObserveOptions): Promise<Observed> {
  // A background window's AX tree can disagree with what is drawn. Bring the
  // target forward before capturing it so refs and the visible window match.
  const frontmost = await bringForward(pid)
  const includeScreenshot = options.includeScreenshot && frontmost
  const getState = () => guardedCall<{
    stateId: string
    nodes: TreeNode[]
    roots: string[]
    focusedRoot?: string
    screenshot?: string
    screenshotTextNotice?: string
    frame?: Record<string, unknown>
  }>("get_app_state", { pid, ...options, includeScreenshot })
  const result = includeScreenshot ? await modelScreenshot.run(true, getState) : await getState()

  const appList = await bridge.call<{
    apps: Array<{ pid: number; name: string; bundleId?: string; version?: string }>
  }>("list_apps")
  const appInfo = appList.apps.find((entry) => entry.pid === pid)
  const appRef: AppRef = {
    name: appName ?? appInfo?.name ?? `pid-${pid}`,
    bundleID: appInfo?.bundleId,
    version: appInfo?.version,
  }
  // Menu bar controls are searchable by computer_press but are not part of the window view.
  const windowNodes = result.nodes.filter((node) => !node.menubar)
  const view = skeletonNodes(windowNodes)
  const tree = formatTree(view, result.roots)
  const summary = observationSummary(windowNodes, view)
  setObservation(appRef, {
    axSignature: axSignature(result.nodes),
    // Only what the model was shown may be remembered.
    ocrText: view
      .flatMap((node) => [node.title, node.value])
      .filter((value): value is string => !!value && value !== HIDDEN)
      .join(" ")
      .slice(0, 2000),
  })

  const findings = scanText(result.nodes.flatMap((node) => [node.title ?? "", node.value ?? ""]).join("\n"))
  if (findings.length) auditCore({ kind: "injection", source: "ax", findings })
  snapshots.set(result.stateId, {
    nodes: result.nodes,
    roots: result.roots,
    focusedRoot: result.focusedRoot,
    text: `${formatTree(result.nodes, result.roots)}\n${result.nodes.flatMap((node) => [node.title ?? "", node.value ?? ""]).join("\n")}`,
    view,
    viewText: tree,
  })
  if (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value ?? "")
  latestStateByPid.set(pid, result.stateId)
  lastObservedPid = pid
  observeOptionsByPid.set(pid, { maxDepth: options.maxDepth, maxNodes: options.maxNodes })
  return { stateId: result.stateId, frontmost, tree, summary, findings, view, screenshot: result.screenshot,
    screenshotTextNotice: result.screenshotTextNotice, frame: result.frame }
}

server.registerTool(
  "computer_observe",
  {
    description:
      "Read an application's accessibility tree (refs, roles, control names). A screenshot is attached by itself when some controls have no name (colour swatches, icon buttons) or the app lists no elements. Actions already report what changed, so observe again only when you need the whole screen.",
    inputSchema: {
      pid: z.number().int().optional().describe("Process id of the app. Default: the app used last."),
      appName: z.string().optional().describe("App name, e.g. TextEdit. Default: the app used last."),
      maxDepth: z.number().int().default(10),
      maxNodes: z.number().int().default(400),
      includeScreenshot: z.boolean().default(false).describe("Not needed: a picture is attached by itself when some controls have no name or the app lists no elements."),
      maxDimension: z.number().int().optional().describe("Long edge of the downscaled screenshot, e.g. 1400."),
    },
  },
  async ({ pid, appName, maxDepth, maxNodes, includeScreenshot, maxDimension }) => {
    try {
      const resolved = pid ?? (appName ? await resolvePid(appName) : await defaultPid())
      let observed = await observeApp(resolved, appName, { maxDepth, maxNodes })
      let note = ""
      // A picture only when it helps: the app lists (almost) nothing, or some controls have no
      // name and can only be told apart by sight.
      const unnamed = unnamedControls(observed.view)
      const needPicture = !describesItsScreen(observed.view) || unnamed >= UNNAMED_FOR_PICTURE
      if (!observed.frontmost) {
        note = "\n(This app is in the background. Use computer_focus before working in it.)"
      } else if (needPicture) {
        // The same look, with a picture: not a second step.
        observed = await insideWait.run(true, () =>
          observeApp(resolved, appName, { maxDepth, maxNodes, includeScreenshot: true, maxDimension: maxDimension ?? 1400 }),
        )
        if (observed.screenshot && unnamed >= UNNAMED_FOR_PICTURE) note = `\n(screenshot attached: ${unnamed} controls have no name; tell them apart by sight, then use their refs)`
      } else if (includeScreenshot) {
        note = "\n(no screenshot: every control above has a name, so work from those refs)"
      }
      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
        { type: "text", text: `stateId: ${observed.stateId}\nsummary: ${observed.summary}\n${observed.tree}${findingsText(observed.findings)}${note}` },
      ]
      if (observed.screenshot) {
        content.push({ type: "image", data: observed.screenshot, mimeType: "image/png" })
        content.push({ type: "text", text: `frame: ${JSON.stringify(observed.frame)}${observed.screenshotTextNotice ? `\n${observed.screenshotTextNotice}` : ""}` })
      }
      return { content }
    } catch (error) {
      return failure(error)
    }
  },
)

const THEN_HELP =
  "A key to press right after, in the same call: tab moves to the next table cell or form field, return saves a single-line field. Fill a table or form with one call per cell."
const SUBMIT_HELP =
  "Press Return right after, in the same call, to save or confirm a single-line field (a reminder, a search box, a file name). Not for documents or notes, where Return adds a new line, or forms that need a Save button."

/** Every action result carries the remaining budget, so no separate status call is needed. */
const withBudget = (value: unknown) => {
  const base = (value && typeof value === "object" ? value : { result: value }) as Record<string, unknown>
  return text({ ...base, budgetLeft: sessionBudget.remaining })
}

/** After an action, report what changed on screen, so the model does not need a separate look.
 *  Waits briefly for the app to settle (at most about half a second). Free: no extra step. */
async function withChanges(result: unknown, params: Record<string, unknown>) {
  const base = (result && typeof result === "object" ? result : { result }) as Record<string, unknown>
  if (base.dryRun) return withBudget(base)
  try {
    const pid =
      pidParam(params, "targetPID") ??
      stateOwner(params) ??
      (await bridge.call<{ pid?: number }>("frontmost_app")).pid
    if (!pid) return withBudget(base)
    const beforeId = latestStateByPid.get(pid)
    const before = beforeId ? snapshots.get(beforeId) : undefined
    const options = observeOptionsByPid.get(pid) ?? DEFAULT_OBSERVE
    let after: Observed | undefined
    let diff = { added: [] as TreeNode[], removed: [] as TreeNode[] }
    for (const wait of SETTLE_MS) {
      await sleep(wait)
      after = await insideWait.run(true, () => observeApp(pid, undefined, options))
      if (!before) break
      const beforeKeys = new Set(before.view.map(snapshotKey))
      const afterKeys = new Set(after.view.map(snapshotKey))
      diff = {
        added: after.view.filter((node) => !beforeKeys.has(snapshotKey(node))),
        removed: before.view.filter((node) => !afterKeys.has(snapshotKey(node))),
      }
      if (diff.added.length || diff.removed.length) break
    }
    if (!after) return withBudget(base)
    const line = (node: TreeNode, withRef: boolean) =>
      `${withRef ? `${node.ref} ` : ""}[${node.role}] ${node.title || node.value || ""}`.trimEnd()
    const cap = (lines: string[]) =>
      lines.length > MAX_CHANGE_LINES ? [...lines.slice(0, MAX_CHANGE_LINES), `...and ${lines.length - MAX_CHANGE_LINES} more`] : lines
    const screen = before
      ? {
          stateId: after.stateId,
          note: "This is the new screen: do not call computer_observe to check. Use these refs next (stateId is optional). Check the result with computer_expect (text, table, or a target ref).",
          added: cap(diff.added.map((node) => line(node, true))),
          removed: cap(diff.removed.map((node) => line(node, false))),
          ...(diff.added.length || diff.removed.length ? {} : { changed: "nothing visible" }),
        }
      : { stateId: after.stateId, note: "This is the new screen: do not call computer_observe to check. Use these refs next.", tree: after.tree }
    // Action evidence: where focus went, and whether structured content disappeared.
    const focusInfo = await bridge.call<ElementInfo>("focused_element", pid ? { pid } : {}).catch(() => undefined)
    const focused = focusInfo && focusInfo.focused !== false && focusInfo.role
      ? {
          role: focusInfo.role,
          ...(focusInfo.title ? { title: focusInfo.title.slice(0, 80) } : {}),
          ...(TYPED_FIELD_ROLES.has(focusInfo.role) && focusInfo.subrole !== "AXSecureTextField" ? { editable: true } : {}),
        }
      : undefined
    const structuredRoles = new Set(["AXTable", "AXGrid", "AXRow", "AXGridRow", "AXCell", "AXGridCell", "AXTextArea"])
    const removedStructure = before ? diff.removed.filter((node) => structuredRoles.has(node.role)) : []
    const warning = removedStructure.length
      ? `This action removed structured content (${[...new Set(removedStructure.map((node) => node.role))].join(", ")}). If that was not intended, undo it at once (for example cmd+z) and verify the undo.`
      : undefined
    return withBudget({ ...base, screen, ...(focused ? { focused } : {}), ...(warning ? { warning } : {}) })
  } catch {
    return withBudget(base)
  }
}

/** Typing check: whether typed text reached the focused field. The field's value is read inside
 *  this process and compared before and after; it is never returned to the model. */
const TYPED_FIELD_ROLES = new Set(["AXTextArea", "AXTextField", "AXComboBox", "AXSearchField"])
/** The helper returns at most 200 characters of a value; longer fields cannot be compared. */
const FIELD_VALUE_CAP = 200
const LANDED_WAITS_MS = [100, 250, 500, 800]
type FieldRead = { key: string; role: string; value?: string }
type Delivery = "unicode" | "keys" | "paste"
type Landing = {
  landed: boolean | null; role?: string; delivery?: Delivery
  reason: "landed" | "not_landed" | "no_focus" | "unreadable_field" | "focus_moved" | "already_present"
}
/** Last delivery method that actually landed for a target, so a failing app is not probed again. */
const deliveryPreference = new Map<string, Delivery>()
const ASCII_KEYABLE = /^[\x20-\x7E\n\t]+$/

async function readField(pid: number | undefined): Promise<FieldRead | undefined> {
  const info = await bridge.call<ElementInfo>("focused_element", pid ? { pid } : {}).catch(() => undefined)
  if (!info || info.focused === false || !info.role) return undefined
  const secure = info.subrole === "AXSecureTextField"
  const direct = TYPED_FIELD_ROLES.has(info.role) && typeof info.value === "string" && info.value.length < FIELD_VALUE_CAP
  // Table cells and composite fields are not text roles; the helper reports their text instead.
  const subtree = typeof info.text === "string" && info.text.length < FIELD_VALUE_CAP
  const value = secure ? undefined : direct ? info.value : subtree ? info.text : undefined
  return {
    key: `${info.pid ?? ""}|${info.role}|${(info.ancestors ?? []).join(">")}`,
    role: info.role,
    ...(value !== undefined ? { value } : {}),
  }
}

function deliveryChain(targetKey: string | undefined): Delivery[] {
  const base: Delivery[] = process.platform === "darwin" ? ["unicode", "keys", "paste"] : ["unicode"]
  const preferred = targetKey ? deliveryPreference.get(targetKey) : undefined
  return preferred ? [preferred, ...base.filter((item) => item !== preferred)] : base
}

/** Only a target that was read and did not change counts as a miss. An unreadable target is reported
 *  as unknown without trying other methods, so text is never sent twice when the first delivery worked. */
function retryableLanding(landing: Landing): boolean {
  return landing.landed === false
}

/** One way to deliver text. The app's own verification (target text before/after) decides whether
 *  it worked; the next method is tried only when this one did not land. */
async function dispatchText(delivery: Delivery, text: string, targetPID: number | undefined): Promise<Record<string, unknown>> {
  if (delivery === "unicode") return guardedCall<Record<string, unknown>>("type_text", { text, targetPID })
  if (delivery === "keys") return guardedCall<Record<string, unknown>>("type_text", { text, targetPID, via: "keys" })
  // Clipboard paste, for apps that ignore both typing paths. Restore the user's clipboard.
  const previous = await guardedCall<{ text?: string }>("clipboard_read").catch(() => undefined)
  await guardedCall("clipboard_write", { text })
  try {
    return await guardedCall<Record<string, unknown>>("press_key", { key: "cmd+v", ...(targetPID ? { targetPID } : {}) })
  } finally {
    await sleep(150)
    if (typeof previous?.text === "string") await guardedCall("clipboard_write", { text: previous.text }).catch(() => undefined)
  }
}

/** true: the focused field now contains the typed value. false: it does not. null: cannot tell
 *  (no readable text field, focus moved, or the field already held the typed text). */
async function textLanded(pid: number | undefined, before: FieldRead | undefined, typed: string): Promise<Landing> {
  if (loadPolicy().dryRun) return { landed: null, reason: "unreadable_field" }
  if (!before) return { landed: null, reason: "no_focus" }
  if (before.value === undefined) return { landed: null, role: before.role, reason: "unreadable_field" }
  const text = typed.normalize("NFC")
  for (const wait of LANDED_WAITS_MS) {
    await sleep(wait)
    const after = await readField(pid)
    if (!after || after.key !== before.key) return { landed: null, role: before.role, reason: "focus_moved" }
    if (after.value === undefined) return { landed: null, role: after.role, reason: "unreadable_field" }
    if (after.value === before.value) {
      if (before.value.normalize("NFC").includes(text)) return { landed: null, role: before.role, reason: "already_present" }
      continue
    }
    const hit = after.value.normalize("NFC").includes(text)
    return { landed: hit, role: after.role, reason: hit ? "landed" : "not_landed" }
  }
  return { landed: false, role: before.role, reason: "not_landed" }
}

/** Read one addressed element's text (through the raw tree only; never returned to the model here). */
async function readTargetText(stateId: string, ref: string): Promise<string | undefined> {
  try {
    const result = await guardedCall<{ text?: string }>("element_text", { stateId, ref, maxChars: FIELD_VALUE_CAP })
    return typeof result.text === "string" ? result.text : undefined
  } catch {
    return undefined
  }
}

/** Target-addressed typing check: whether the addressed element itself contains the typed text. */
async function targetLanded(stateId: string, ref: string, before: string | undefined, typed: string): Promise<Landing> {
  if (before === undefined) return { landed: null, reason: "unreadable_field" }
  const text = typed.normalize("NFC")
  if (before.normalize("NFC").includes(text)) return { landed: null, reason: "already_present" }
  for (const wait of LANDED_WAITS_MS) {
    await sleep(wait)
    const after = await readTargetText(stateId, ref)
    if (after === undefined) return { landed: null, reason: "unreadable_field" }
    if (after === before) continue
    const hit = after.normalize("NFC").includes(text)
    return { landed: hit, reason: hit ? "landed" : "not_landed" }
  }
  return { landed: false, reason: "not_landed" }
}

function typingReport(landings: Landing[], target?: { ref: string; role?: string }): Record<string, unknown> {
  const landed = landings.map((entry) => entry.landed)
  const lost = landings.flatMap((entry, index) => (entry.landed === false ? [index + 1] : []))
  const unknown = landings.flatMap((entry, index) => (entry.landed === null ? [index + 1] : []))
  const roles = [...new Set(landings.map((entry) => entry.role).filter((role): role is string => !!role))]
  const reason = landings.find((entry) => entry.landed === null)?.reason
  const delivery = landings.map((entry) => entry.delivery)
  const fellBack = delivery.some((item) => item && item !== "unicode")
  const roleNote = target ? ` in ${target.ref}${target.role ? ` (${target.role})` : ""}` : roles.length ? ` (focused ${roles.join(", ")})` : ""
  const fallbackNote = fellBack
    ? ` Delivered with ${[...new Set(delivery.filter((item) => item && item !== "unicode"))].join("/")} after direct typing did not land.`
    : ""
  const note = lost.length
    ? `Value ${lost.join(", ")} was not confirmed${roleNote} after trying every delivery method. Click into the intended field or cell, or pass \`ref\` to target it, then retype and verify the result.`
    : unknown.length
      ? reason === "already_present"
        ? `Value ${unknown.join(", ")} was already present before typing${roleNote}. Confirm the result with computer_expect.`
        : reason === "focus_moved"
          ? `Focus moved while checking value ${unknown.join(", ")}; placement could not be verified${roleNote}. Check where focus is, then verify with computer_expect or pass \`ref\`.`
          : `Could not verify where value ${unknown.join(", ")} landed${roleNote}: the target exposed no readable text field. Click into the intended field or cell, or call computer_type with \`ref\` to target and verify one element, then confirm with computer_expect.`
      : `All typed values are present${roleNote}.${fallbackNote} Verify the result layout (for example a table with computer_expect table) before finishing.`
  return { landed, delivery, note, ...(target ? { target } : {}) }
}
/** Press a key in the app right after typing: Return saves a single-line field, Tab moves to the
 *  next table cell or form field. Runs through the same gate; not a separate step. */
async function pressAfter(key: string, pid: number | undefined) {
  return insideWait.run(true, () => guardedCall("press_key", { key, ...(pid ? { targetPID: pid } : {}) }))
}

server.registerTool(
  "computer_screenshot",
  {
    description:
      "Capture a display (main by default). Returns a downscaled PNG plus frame metadata. Coordinates for computer_click must come from the frameId returned here.",
    inputSchema: {
      maxDimension: z.number().int().optional().describe("Long edge in pixels. Default: native resolution."),
      displayId: z.number().int().optional().describe("Display id from computer_list_displays. Default: main display."),
      scanForInjection: z.boolean().default(false).describe("Run on-device OCR and scan screen text for injection patterns."),
    },
  },
  async ({ maxDimension, displayId, scanForInjection }) => {
    try {
      const result = await modelScreenshot.run(true, () => guardedCall<{
        screenshot: string; frame: { frameId: string } & Record<string, unknown>; screenshotTextNotice?: string
      }>(
        "capture_display",
        { maxDimension, displayId },
      ))
      let warning = result.screenshotTextNotice ?? ""
      if (scanForInjection) {
        const ocr = await guardedCall<{ text: string[] }>("ocr", { frameId: result.frame.frameId })
        const app = currentApp()
        if (app) {
          setObservation(app, { ocrHash: hash(ocr.text.join("|")) })
        }
        const findings = scanText(ocr.text.join("\n"))
        if (findings.length) auditCore({ kind: "injection", source: "ocr", findings })
        warning = findingsText(findings) || warning
      }
      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
        { type: "text", text: `frame: ${JSON.stringify(result.frame)}${warning ? `\n${warning}` : ""}` },
        { type: "image", data: result.screenshot, mimeType: "image/png" },
      ]
      return { content }
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_ax_action",
  {
    description:
      "Act on an element by ref. Use computer_edit_text for a partial edit. Replacing a nonempty text area with set_value requires replaceEntireText: true and is checked after the edit. To press a control by name use computer_press.",
    inputSchema: {
      stateId: z.string().optional().describe("Screen id; leave out to use the latest screen."),
      ref: z.string().describe("Element id from the latest screen, e.g. e12."),
      action: z.enum(["press", "set_value", "confirm"]).describe("press a control, set_value of a field (pass value), or confirm."),
      value: z.string().optional(),
      replaceEntireText: z.boolean().optional().describe("Only when the user intends to replace all existing text in a text area."),
      submit: z.boolean().optional().describe(SUBMIT_HELP),
      then: z.string().optional().describe(THEN_HELP),
    },
  },
  async ({ stateId, ref, action, value, replaceEntireText, submit, then }) => {
    try {
      const params = { stateId, ref, action, value, replaceEntireText }
      const result = await guardedCall<Record<string, unknown>>("ax_action", params)
      if (result.verified === false) return { ...withBudget(result), isError: true }
      const key = then ?? (submit ? "return" : undefined)
      if (key && action === "set_value") {
        await pressAfter(key, stateOwner(params))
        return withChanges({ ...result, then: key }, params)
      }
      return withChanges(result, params)
    } catch (error) {
      return failure(error)
    }
  },
)

if (process.platform === "darwin") server.registerTool("computer_edit_text", {
  description: "Replace exact text in one editable field of the named frontmost document, preserving the surrounding text and formatting. Defaults to exactly one match. For a deliberate bulk edit in this field, provide the expected match count. Does not save the document.",
  inputSchema: z.strictObject({
    stateId: z.string().optional(),
    ref: z.string().min(1).describe("Text field ref from computer_observe."),
    find: z.string().min(1).max(100_000),
    replace: z.string().max(100_000),
    expectedMatches: z.number().int().min(1).max(1000).default(1),
  }).refine(({ find, replace }) => find !== replace, { message: "Find and replacement text must differ." }),
}, async (params, { signal }) => {
  try {
    const result = await guardedCallOnce<{ verified?: boolean; dryRun?: boolean }>("edit_text", params, undefined, signal)
    if (!result.dryRun && !result.verified) return { ...withBudget(result), isError: true }
    return withChanges(result, params)
  } catch (error) {
    return failure(error)
  }
})

server.registerTool(
  "computer_click",
  {
    description:
      "Click at image coordinates from the most recent computer_screenshot frame. Coordinates are bound to frameId; stale frames are rejected.",
    inputSchema: {
      frameId: z.string(),
      x: z.number().describe("X in screenshot pixels, from the top-left."),
      y: z.number().describe("Y in screenshot pixels, from the top-left."),
      button: z.enum(["left", "right", "middle"]).default("left"),
      count: z.number().int().default(1),
      modifiers: z.array(z.string()).default([]).describe("Keys held during the click, e.g. ['shift'] or ['cmd']."),
      targetPID: z.number().int().optional().describe("Post input to this process instead of the global pointer."),
    },
  },
  async ({ frameId, x, y, button, count, modifiers, targetPID }) => {
    try {
      const params = { frameId, x, y, button, count, modifiers, targetPID }
      return withChanges(await guardedCall("click", params), params)
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_drag",
  {
    description: "Drag between two points in the same screenshot frame.",
    inputSchema: {
      frameId: z.string(),
      x1: z.number(),
      y1: z.number(),
      x2: z.number(),
      y2: z.number(),
      targetPID: z.number().int().optional(),
    },
  },
  async ({ frameId, x1, y1, x2, y2, targetPID }) => {
    try {
      const params = { frameId, x1, y1, x2, y2, targetPID }
      return withChanges(await guardedCall("drag", params), params)
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_type",
  {
    description:
      "Type Unicode text at the current focus, or into one element by `ref`. To fill several cells or fields in order (a table, a form, a list of items), pass `texts` and the key pressed between them (`between`, default tab). Returns `landed` per value (true verified, false not confirmed, null could not be verified) with a note giving the next step.",
    inputSchema: {
      text: z.string().optional(),
      texts: z.array(z.string()).optional().describe("Several values typed in order, with the `between` key pressed between them."),
      between: z.string().optional().describe("Key between values in `texts`: tab (default) for cells and fields, return for list items."),
      stateId: z.string().optional().describe("Screen id for `ref`; leave out to use the latest screen."),
      ref: z.string().optional().describe("Element to type into, from the latest screen. It is focused first and its own text is verified. Use with a single `text`."),
      targetPID: z.number().int().optional().describe("Type into this process without changing focus."),
      submit: z.boolean().optional().describe(SUBMIT_HELP),
      then: z.string().optional().describe(THEN_HELP),
    },
  },
  async ({ text: single, texts, between, stateId: givenState, ref: targetRef, targetPID, submit, then }) => {
    try {
      const values = texts?.length ? texts : single !== undefined ? [single] : []
      if (!values.length) throw new Error("Pass `text`, or `texts` for several values.")
      if (targetRef && values.length > 1) throw new Error("`ref` types into one element. Pass a single `text`; use `texts` with `between` to move across elements.")
      const shortcut = values.find((item) => /\b(cmd|command|ctrl|control|option|alt|shift)\s*\+/i.test(item))
      if (shortcut)
        throw new Error(
          `"${shortcut}" looks like a shortcut. Use computer_key with { key: "${shortcut.toLowerCase()}" } instead of typing it.`,
        )
      const value = values.join("\n")
      const params = { text: value, targetPID }
      await backToWorkingApp(targetPID)
      const pid = targetPID ?? stateOwner({})
      // The app whose focused field the typing check reads (never used to route keys).
      const fieldPid = pid ?? lastObservedPid
      let target: { stateId: string; ref: string; role?: string } | undefined
      if (targetRef) {
        const stateId = givenState ?? lastStateId
        const info = stateId ? stateRefs.get(stateId)?.get(targetRef) : undefined
        if (!stateId || !info) return failure(`Ref ${targetRef} is not in the latest screen. Call computer_observe for fresh refs, then retry.`)
        target = { stateId, ref: targetRef, role: info.role }
        // Focus the addressed element first: keyboard focus where the app supports it, else a real click.
        let focused = false
        try {
          const result = await guardedCall<{ focused?: boolean }>("focus_element", { stateId, ref: targetRef })
          focused = result.focused !== false
        } catch {
          focused = false
        }
        if (!focused) await guardedCall("click_ref", { stateId, ref: targetRef, ...(pid ? { targetPID: pid } : {}) })
      }
      // One step for the whole list; every value and key still passes the gate and the item rule.
      const result = await asOneStep(async () => {
        let last: Record<string, unknown> = {}
        const landings: Landing[] = []
        for (const [index, item] of values.entries()) {
          if (index > 0) await pressAfter(between ?? "tab", pid)
          const probe = target ? undefined : await readField(fieldPid)
          const preferenceKey = target
            ? `${fieldPid ?? ""}|${target.role ?? "target"}`
            : probe?.key ?? `${fieldPid ?? ""}|focus`
          let landing: Landing = { landed: null, reason: "unreadable_field" }
          let delivered: Delivery = "unicode"
          for (const candidate of deliveryChain(preferenceKey)) {
            if (candidate === "keys" && !ASCII_KEYABLE.test(item)) continue
            if (candidate === "paste" && !item) continue
            delivered = candidate
            if (target) {
              const beforeTarget = item ? await readTargetText(target.stateId, target.ref) : undefined
              last = await dispatchText(candidate, item, targetPID)
              landing = last.dryRun ? { landed: null, reason: "unreadable_field" } : await targetLanded(target.stateId, target.ref, beforeTarget, item)
            } else {
              const before = item ? await readField(fieldPid) : undefined
              last = await dispatchText(candidate, item, targetPID)
              landing = last.dryRun ? { landed: null, reason: "unreadable_field" } : await textLanded(fieldPid, before, item)
            }
            // A gate-handled result (the human typed it, or the action was refused) is final.
            if (last.dryRun || last.typedBy !== undefined || !retryableLanding(landing)) break
          }
          landing = { ...landing, delivery: delivered }
          if (landing.landed === true) {
            deliveryPreference.set(preferenceKey, delivered)
            if (deliveryPreference.size > 200) deliveryPreference.delete(deliveryPreference.keys().next().value ?? "")
          }
          landings.push(landing)
        }
        return { ...last, typed: values.length, ...typingReport(landings, target) }
      })
      const key = then ?? (submit ? "return" : undefined)
      if (key) {
        await pressAfter(key, targetPID ?? stateOwner({}))
        return withChanges({ ...result, then: key }, params)
      }
      return withChanges(result, params)
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_focus_element",
  {
    description:
      "Give one element keyboard focus (for example a slider or a list row), so arrow keys and Return go to it. Use after computer_scroll_to when a control has no clickable geometry.",
    inputSchema: {
      stateId: z.string().optional().describe("Screen id; leave out to use the latest screen."),
      ref: z.string().describe("Element id from the latest screen, e.g. e12."),
    },
  },
  async ({ stateId, ref }) => {
    try {
      return withBudget(await guardedCall("focus_element", { stateId, ref }))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_key",
  {
    description: "Press a key or chord, e.g. return, escape, cmd+s, shift+tab.",
    inputSchema: { key: z.string(), targetPID: z.number().int().optional() },
  },
  async ({ key, targetPID }) => {
    try {
      const params = { key, targetPID }
      await backToWorkingApp(targetPID)
      return withChanges(await guardedCall("press_key", params), params)
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_scroll",
  {
    description: "Scroll the mouse wheel by a pixel delta (negative scrolls up).",
    inputSchema: { delta: z.number().int(), targetPID: z.number().int().optional() },
  },
  async ({ delta, targetPID }) => {
    try {
      const params = { delta, targetPID }
      return withChanges(await guardedCall("scroll", params), params)
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_scroll_to",
  {
    description:
      "Scroll an element's area until the element is on screen (for a control that exists but lies below the visible area), then report its position. Use before clicking it.",
    inputSchema: {
      stateId: z.string().optional().describe("Screen id; leave out to use the latest screen."),
      ref: z.string().describe("Element id from the latest screen, e.g. e12."),
    },
  },
  async ({ stateId, ref }) => {
    try {
      return withBudget(await guardedCall("scroll_to_visible", { stateId, ref }))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_cursor",
  {
    description: "Read the current pointer position in global display points.",
    inputSchema: {},
  },
  async () => {
    try {
      return text(await bridge.call("cursor_position"))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_list_displays",
  {
    description: "List connected displays with pixel/point sizes and global top-left origins.",
    inputSchema: {},
  },
  async () => {
    try {
      return text(await bridge.call("list_displays"))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_frontmost_app",
  {
    description: "Read the currently frontmost app. Useful before sending input.",
    inputSchema: {},
  },
  async () => {
    try {
      return text(await bridge.call("frontmost_app"))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_zoom",
  {
    description:
      "Crop a region of a captured frame from the full-resolution image. Returns a new frame bound to the zoomed pixels.",
    inputSchema: {
      frameId: z.string(),
      x: z.number(),
      y: z.number(),
      width: z.number(),
      height: z.number(),
      maxDimension: z.number().int().optional(),
    },
  },
  async ({ frameId, x, y, width, height, maxDimension }) => {
    try {
      const result = await guardedCall<{ screenshot: string; frame: Record<string, unknown> }>("zoom", {
        frameId, x, y, width, height, maxDimension,
      })
      return {
        content: [
          { type: "text" as const, text: `frame: ${JSON.stringify(result.frame)}` },
          { type: "image" as const, data: result.screenshot, mimeType: "image/png" },
        ],
      }
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_ocr",
  {
    description: "Recognize text from a captured frame on device, then scan it for injection patterns.",
    inputSchema: { frameId: z.string() },
  },
  async ({ frameId }) => {
    try {
      const result = await guardedCall<{ text: string[] }>("ocr", { frameId })
      const app = currentApp()
      if (app) {
        setObservation(app, { ocrHash: hash(result.text.join("|")) })
      }
      const findings = scanText(result.text.join("\n"))
      if (findings.length) auditCore({ kind: "injection", source: "ocr_tool", findings })
      // Where text is, never what it says: words are read by ref, within the task's scope.
      return text({ ...shieldOcr(result), findings, warning: findingsText(findings) || undefined })
    } catch (error) {
      return failure(error)
    }
  },
)

registerVisualTools({
  server,
  guardedCall,
  runInsideWait: (run) => insideWait.run(true, run),
  withChanges,
  text,
  failure,
  currentScope,
  typedByAgent,
  latestViewText: () => (lastStateId ? snapshots.get(lastStateId)?.viewText : undefined),
})

server.registerTool(
  "computer_diff",
  {
    description: "Compare two observed AX states and report added/removed elements.",
    inputSchema: { before: z.string(), after: z.string() },
  },
  async ({ before, after }) => {
    const a = snapshots.get(before)
    const b = snapshots.get(after)
    if (!a || !b) return failure("Unknown stateId. Call computer_observe with the same state ids.")
    const diff = diffSnapshots({ ...a, nodes: a.view }, { ...b, nodes: b.view })
    const evidenceID = randomUUID()
    auditCore({
      kind: "verified",
      detail: {
        evidenceID,
        verifier: "diff",
        app: currentApp(),
        diff,
        action: lastAction,
        choice: lastAction
          ? {
              label: typeof lastAction.params.label === "string" ? lastAction.params.label : undefined,
              ref: typeof lastAction.params.ref === "string" ? lastAction.params.ref : undefined,
              method: lastAction.method,
            }
          : undefined,
      },
    })
    return text({ ...diff, evidenceID })
  },
)

/** Refs in the subtree rooted at `root` (inside the given snapshot nodes). */
function subtreeRefs(nodes: Array<{ ref?: string; children?: string[] }>, root: string): Set<string> {
  const byRef = new Map(nodes
    .filter((node): node is { ref: string; children?: string[] } => typeof node.ref === "string")
    .map((node) => [node.ref, node]))
  const out = new Set<string>()
  const visit = (ref: string, depth: number) => {
    if (depth > 60 || out.has(ref)) return
    out.add(ref)
    for (const child of byRef.get(ref)?.children ?? []) visit(child, depth + 1)
  }
  if (byRef.has(root)) visit(root, 0)
  return out
}

server.registerTool(
  "computer_expect",
  {
    description:
      "Check the screen for expected (or forbidden) text, and optionally for an exact table structure. " +
      "Pass `table` as rows of cell values (for example [[\"IATA\",\"ICAO\"],[\"SIN\",\"WSSS\"]]). " +
      "Pass `ref` to verify one specific element instead of the whole screen. " +
      "Returns `status`: verified, failed, or unknown (placement or structure could not be read; the note gives the next step). " +
      "Use after actions to verify success; never report a task done unless this passed. Without stateId it checks the latest observation (actions report a fresh one).",
    inputSchema: {
      stateId: z.string().optional().describe("Defaults to the latest observation."),
      ref: z.string().optional().describe("Verify only this element's subtree (from the latest screen)."),
      text: z.string().optional(),
      notText: z.string().optional(),
      table: z.array(z.array(z.string())).optional().describe("Exact rows and cell text to verify in a table or grid."),
    },
  },
  async ({ stateId: given, ref, text: expected, notText, table }) => {
    const stateId = given ?? lastStateId
    const snapshot = stateId ? snapshots.get(stateId) : undefined
    if (!stateId || !snapshot) return failure("Nothing observed yet. Call computer_observe first.")
    if (ref && !snapshot.view.some((node) => node.ref === ref) && !snapshot.nodes.some((node) => node.ref === ref)) {
      return text({
        ok: false, status: "unknown", ref, stateId,
        hasExpected: false, hasForbidden: false, tableMatched: table ? false : true,
        note: `Ref ${ref} is not in this screen, so the target could not be verified.`,
        next: "Call computer_observe for fresh refs, then repeat computer_expect with the new ref.",
      })
    }
    const refs = ref ? subtreeRefs(snapshot.nodes, ref) : undefined
    const scopedView = refs ? snapshot.view.filter((node) => refs.has(node.ref)) : snapshot.view
    const scopedNodes = refs ? snapshot.nodes.filter((node) => refs.has(node.ref)) : snapshot.nodes
    const scopedText = ref ? scopedView.flatMap((node) => [node.title ?? "", node.value ?? ""]).join("\n") : snapshot.viewText
    const contains = (needle: string) => scopedText.toLowerCase().includes(needle.toLowerCase())
    const hasExpected = expected ? contains(expected) : true
    const hasForbidden = notText ? contains(notText) : false
    const tableMatched = table ? tableMatches(scopedNodes, table) : true
    const structureUnreadable = !!table && !tableMatched && !hasTableStructure(scopedNodes)
    const targetUnreadable = !!ref && !!expected && !hasExpected && !scopedText.trim()
    // Each check reports its own status, so one unreadable check never fails (or downgrades) a
    // check that passed. Worst status across checks decides overall, with verified beating unknown.
    const textRequested = !!(expected || notText)
    const textStatus: CheckStatus | undefined = !textRequested
      ? undefined
      : (expected && !hasExpected) || hasForbidden
        ? targetUnreadable ? "unknown" : "failed"
        : "verified"
    const tableStatus: CheckStatus | undefined = !table
      ? undefined
      : tableMatched ? "verified" : structureUnreadable ? "unknown" : "failed"
    const checks = { ...(textStatus ? { text: textStatus } : {}), ...(tableStatus ? { table: tableStatus } : {}) }
    const statuses = Object.values(checks)
    const status: CheckStatus | "verified" = statuses.includes("failed") ? "failed"
      : statuses.includes("verified") ? "verified"
        : statuses.length ? "unknown" : "verified"
    const ok = status === "verified"
    const failed = status === "failed"
    const unknown = status === "unknown"
    const note = ok
      ? undefined
      : targetUnreadable
        ? "The target element exposed no readable text, so its content could not be verified."
        : structureUnreadable || (unknown && tableStatus === "unknown")
          ? "No table or grid structure could be read here, so cell placement could not be verified."
          : !hasExpected
            ? "The expected text was not found on the target."
            : hasForbidden
              ? "The forbidden text is present on the target."
              : "The table rows or cell placement did not match the expected layout."
    const next = ok
      ? undefined
      : targetUnreadable
        ? `Call computer_read_text on ${ref} or observe again, then verify the intended element.`
        : structureUnreadable || (unknown && tableStatus === "unknown")
          ? "Observe the app again with more depth (computer_observe maxDepth 14) or verify each cell with computer_expect({ text, ref })."
          : !hasExpected
            ? "Observe the target again and retry the step or undo it, then verify again."
            : hasForbidden
              ? "Undo the change at once and verify the undo."
              : "Check the cells with computer_observe or verify each cell by ref, and fix the layout."
    const evidenceID = randomUUID()
    if (ok) {
      auditCore({
        kind: "verified",
        detail: {
          evidenceID,
          verifier: table ? "expect_table" : "expect",
          app: currentApp(),
          expectedText: expected,
          ref,
          action: lastAction,
          choice: lastAction
            ? {
                label: typeof lastAction.params.label === "string" ? lastAction.params.label : undefined,
                ref: typeof lastAction.params.ref === "string" ? lastAction.params.ref : undefined,
                method: lastAction.method,
              }
            : undefined,
        },
      })
    } else if (lastAction && failed) {
      recordNegative({
        app: currentApp() ?? { name: "unknown" },
        intent: expected ?? JSON.stringify(table ?? ""),
        signature: actionSignature(lastAction.method, lastAction.params),
        reason: "expect_failed",
      })
    }
    return text({ ok, status, checks, ...(ref ? { ref } : {}), hasExpected, hasForbidden, tableMatched, stateId, evidenceID: ok ? evidenceID : undefined, ...(note ? { note } : {}), ...(next ? { next } : {}) })
  },
)

server.registerTool(
  "computer_clipboard_read",
  {
    description: "Read plain text from the clipboard.",
    inputSchema: {},
  },
  async () => {
    try {
      // The clipboard often holds a password or a key: only its length is shown.
      return text(shieldResult("clipboard_read", await guardedCall("clipboard_read"), currentScope()))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_clipboard_write",
  {
    description: "Write plain text to the clipboard.",
    inputSchema: { text: z.string() },
  },
  async ({ text: value }) => {
    try {
      return text(await guardedCall("clipboard_write", { text: value }))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_prune_frames",
  {
    description: "Drop older captured frames so stale screenshots cannot be acted on.",
    inputSchema: { keepRecent: z.number().int().default(3) },
  },
  async ({ keepRecent }) => {
    try {
      return text(await guardedCall("prune_frames", { keepRecent }))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_status",
  {
    description: "Report the budget left for this task, stuck detector state, and active safety policy.",
    inputSchema: {},
  },
  async () => {
    const policy = loadPolicy()
    return text({
      stepsUsed: sessionBudget.used,
      maxSteps: sessionBudget.unlimited ? null : sessionBudget.maxSteps,
      timeoutMs: sessionBudget.unlimited ? null : sessionBudget.timeoutMs,
      unlimited: sessionBudget.unlimited,
      left: sessionBudget.remaining,
      budgetNote: "The budget counts computer actions and the time they run, not thinking. Only the user can start a new one.",
      stuck: watchdog.stuck,
      dryRun: policy.dryRun,
      sessionID: policy.sessionID ?? null,
      grants: policy.grants,
      sessionActive: !!activeSessionKey(),
      hiddenApps: hiddenAppCount(),
      escStop: bridge.running ? await bridge.call("stop_status").catch(() => null) : null,
    })
  },
)

server.registerTool(
  "computer_reset",
  {
    description:
      "Clear the stuck detector so a blocked action may be tried again after you change approach. It does not reset the step or time budget: only the user can start a new budget.",
    inputSchema: {},
  },
  async () => {
    watchdog.reset()
    auditCore({ kind: "reset", what: "stuck_detector" })
    return text({ stuckCleared: true, budgetLeft: sessionBudget.remaining })
  },
)


const windowTools = createWindowTools({
  server,
  bridge,
  budget: sessionBudget,
  guardedCallOnce,
  text,
  failure,
  clearWorkingState,
  taskOpenedWindows,
})
windowTools.register()

server.registerTool(
  "computer_capture_window",
  {
    description:
      "Capture a single on-screen window by windowId from computer_list_windows. Returns a frame bound to that window's origin.",
    inputSchema: {
      windowId: z.number().int(),
      maxDimension: z.number().int().optional(),
    },
  },
  async ({ windowId, maxDimension }) => {
    try {
      const result = await modelScreenshot.run(true, () => guardedCall<{
        screenshot: string; frame: Record<string, unknown>; screenshotTextNotice?: string
      }>(
        "capture_window",
        { windowId, maxDimension, includeFloating: true },
      ))
      return {
        content: [
          { type: "text" as const, text: `frame: ${JSON.stringify(result.frame)}${result.screenshotTextNotice ? `\n${result.screenshotTextNotice}` : ""}` },
          { type: "image" as const, data: result.screenshot, mimeType: "image/png" },
        ],
      }
    } catch (error) {
      return failure(error)
    }
  },
)

/** Ask the user at the moment an unapproved app is targeted, and grant only that app
 *  to the session that already holds the lock. No approval when no session exists:
 *  the agent must then call computer_ctl_request_access as before. */
async function approveAppForSession(identifier: string): Promise<boolean> {
  const policy = loadPolicy()
  if (!policy.sessionID || policy.dryRun) return false
  const app = await appForIdentifier(identifier)
  const name = app.name || identifier
  const answer = await askHuman(`Allow computer use to control ${name} for this session?`, {
    yes: "Allow",
    no: "Deny",
  })
  if (answer !== "allow") {
    auditDecision("deny", policy.sessionID, { reason: "native_approval_denied", app: name })
    return false
  }
  try {
    requireCurrentTask(policy)
    const apps = [...new Set([name, app.bundleId, identifier].filter((value): value is string => !!value))]
    grantAccess({ sessionID: policy.sessionID, apps, approvedVia: "native_prompt" })
    auditDecision("tool", policy.sessionID, { reason: "native_approval", app: name, apps })
    return true
  } catch (error) {
    auditDecision("deny", policy.sessionID, {
      reason: "native_approval_failed",
      app: name,
      message: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

server.registerTool(
  "computer_launch_app",
  {
    description: "Open an app by name or bundle ID. Usually returns its first screen (stateId and elements); use computer_observe if you need more state. If the app is not approved, the user is asked before it opens.",
    inputSchema: {
      identifier: z.string().optional().describe("App name or bundle id, e.g. Notes or com.apple.Notes."),
      name: z.string().optional().describe("Same as identifier."),
      appName: z.string().optional().describe("Same as identifier."),
    },
  },
  async ({ identifier, name, appName }) => {
    try {
      const id = identifier ?? name ?? appName
      if (!id) throw new Error("Pass the app's name, e.g. { identifier: \"Notes\" }.")
      const existing = await knownWindowIds()
      let launched: Record<string, unknown>
      try {
        launched = await guardedCall<Record<string, unknown>>("launch_app", { identifier: id })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!/not approved/.test(message)) throw error
        if (!(await approveAppForSession(id))) {
          throw new Error(
            `${message} Approval was not granted; the user can approve with computer_ctl_request_access.`,
          )
        }
        launched = await guardedCall<Record<string, unknown>>("launch_app", { identifier: id })
      }
      // Return the app's first screen too, so no separate observe is needed (free: not a step).
      try {
        const app = await appForIdentifier(id)
        const list = await bridge.call<{ apps: Array<{ pid: number; name: string; bundleId?: string }> }>("list_apps")
        const running = list.apps.find((entry) => appMatches(app.name, entry) || (app.bundleId && entry.bundleId === app.bundleId))
        if (running) {
          let seen: Observed | undefined
          for (const wait of [300, 600, 900]) {
            await sleep(wait)
            seen = await insideWait.run(true, () => observeApp(running.pid, running.name, DEFAULT_OBSERVE))
            if (describesItsScreen(seen.view)) break
          }
          if (seen) {
            let openedWindowId: number | undefined
            if (seen.frontmost && existing && !launched.dryRun) {
              const listed = await bridge.call<{ windows: ItemWindow[] }>("list_windows", { includeState: true, approvedPids: [running.pid], pid: running.pid }).catch(() => undefined)
              const window = listed?.windows.find(({ pid, focused }) => pid === running.pid && focused === true)
              if (window?.windowId && !existing.has(window.windowId)) {
                rememberOpenedWindow(window, existing)
                if (taskOpenedWindows.has(window.windowId)) openedWindowId = window.windowId
              }
            }
            return text(`${JSON.stringify({ ...launched, pid: running.pid, openedWindowId })}\nstateId: ${seen.stateId}\nsummary: ${seen.summary}\n${seen.tree}${findingsText(seen.findings)}`)
          }
        }
      } catch {
        // The launch worked; the first look is only a shortcut.
      }
      return text(launched)
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_activate_window",
  {
    description: "Bring an approved app forward by pid and check it is frontmost. Use computer_focus to name an app or exact window.",
    inputSchema: { pid: z.number().int() },
  },
  ({ pid }, { signal }) => focusTool(pid, signal),
)

async function focusApp(pid: number, signal: AbortSignal) {
  const result = await guardedCallOnce<{ dryRun?: boolean; outcome?: string; focused?: boolean; windowId?: number }>("activate_app", { pid }, undefined, signal)
  if (result.dryRun) return { outcome: "dry_run", pid, activated: false, focused: false, dryRun: true }
  const front = await bridge.call<{ pid?: number }>("frontmost_app")
  const focused = front.pid === pid && result.focused !== false
  clearWorkingState(focused ? pid : undefined)
  return { outcome: focused ? result.outcome ?? "applied" : "not_applied", pid, activated: focused, focused,
    ...(focused && result.windowId ? { windowId: result.windowId } : {}),
    ...(!focused ? { message: "The requested app did not become frontmost. Check for a dialog or let the user switch to it." } : {}) }
}

async function focusTool(pid: number, signal: AbortSignal) {
  try {
    const result = await focusApp(pid, signal)
    return { ...withBudget(result), ...(result.outcome === "not_applied" ? { isError: true } : {}) }
  } catch (error) {
    return failure(error)
  }
}

server.registerTool("computer_focus", {
  description: "Bring one approved running app or exact macOS window to the front and verify focus in the same call. Pass exactly one selector.",
  inputSchema: z.strictObject({ windowId: windowIdSchema.optional(), appName: z.string().min(1).optional(), pid: z.number().int().positive().optional() })
    .refine(({ windowId, appName, pid }) => [windowId, appName, pid].filter((value) => value !== undefined).length === 1, { message: "Specify exactly one of windowId, appName, or pid." }),
}, async ({ windowId, appName, pid }, { signal }) => {
  if (windowId !== undefined) {
    if (process.platform !== "darwin") return failure("Focusing an exact window ID requires macOS. Pass an appName or pid.")
    return windowTools.runWindowTool("window_action", { windowId, action: "focus" }, signal)
  }
  try {
    return await focusTool(pid ?? await resolvePid(appName), signal)
  } catch (error) {
    return failure(error)
  }
})


server.registerTool(
  "computer_read_text",
  {
    description:
      "Read the text of one element (a note, document or message body) by ref. " +
      "Returns up to 2000 characters; pass the returned nextOffset to read more. Secrets and password fields stay hidden.",
    inputSchema: {
      stateId: z.string().optional().describe("Screen id; leave out to use the latest screen."),
      ref: z.string().describe("Element id from the latest screen, e.g. e12."),
      offset: z.number().int().min(0).default(0).describe("Where to start; pass the nextOffset a previous read returned."),
    },
  },
  async ({ stateId: given, ref, offset }) => {
    try {
      const stateId = given ?? lastStateId
      const nodes = stateId ? rawStates.get(stateId) : undefined
      if (!stateId || !nodes) return failure("Unknown screen. Call computer_observe first, then pass the ref of the item to read.")
      const allowed = readAllowed(nodes, ref, currentScope())
      if (!allowed.ok) {
        auditCore({ kind: "deny", reason: "read_outside_task", method: "element_text", ref })
        return failure(allowed.reason)
      }
      const result = await guardedCall<{ text: string; truncated?: boolean }>("element_text", {
        stateId,
        ref,
        maxChars: offset + READ_CHUNK + 1,
      })
      const chunk = result.text.slice(offset, offset + READ_CHUNK)
      const more = result.text.length > offset + READ_CHUNK
      auditCore({ kind: "read", ref, offset, chars: chunk.length })
      return text({
        ref,
        text: maskSecrets(chunk),
        offset,
        nextOffset: more ? offset + READ_CHUNK : null,
      })
    } catch (error) {
      return failure(error)
    }
  },
)

const PRESSABLE = ["AXButton", "AXMenuItem", "AXMenuBarItem", "AXRadioButton", "AXCheckBox", "AXTab", "AXLink",
  "AXPopUpButton", "AXMenuButton", "AXDisclosureTriangle", "AXSegmentedControl", "AXRow", "AXCell", "AXStaticText", "AXImage"]

async function openFingerprint(pid: number, selection: Awaited<ReturnType<typeof readSelection>>) {
  // Compare live screens only after a failure. A new observation alone must not clear the refusal.
  const state = await bridge.call<{ nodes: TreeNode[] }>("get_app_state", { pid, maxDepth: 10, maxNodes: 400, scratch: true })
    .catch(() => undefined)
  return {
    selection: hash(JSON.stringify(selection)),
    screen: state && hash(JSON.stringify(state.nodes.map((node) => [snapshotKey(node), node.selected === true]))),
  }
}

function matchingItems(snapshot: Snapshot, targets: string[], finder: boolean) {
  let nodes = snapshot.nodes
  if (finder) {
    const { focusedRoot } = snapshot
    if (!focusedRoot) throw new Error("No focused Finder window. Open the requested folder in Finder and observe it before retrying.")
    const parentOf = parents(nodes)
    nodes = nodes.filter((node) => {
      let ref: string | undefined = node.ref
      for (let depth = 0; ref && depth < 40; depth++, ref = parentOf.get(ref)) {
        if (ref === focusedRoot) return true
      }
      return false
    })
  }
  const byRef = new Map(nodes.map((node) => [node.ref, node]))
  return [...new Set(listItems(nodes).values())].flatMap((item) => {
    const label = itemLabel(item.ref, byRef)
    return label && targets.some((target) => matchesItemName(label, target)) ? [{ item, label }] : []
  })
}

/** Find one uniquely named list item in the app's current view. Shared by Open and Open in app. */
async function namedListItem(name: string, targetPID: number, appName?: string) {
  const policy = loadPolicy()
  const scope = taskScope(policy.task, policy.targets, policy.clarifiedTargets)
  const targets = scope.targets.filter((target) => matchesItemName(name, target) || matchesItemName(target, name))
  if (!targets.length) refuseItem("unnamed_list_item", "press_key", policy)
  const app = await appForPid(targetPID)
  const finder = isFinder(app)

  // An item can have several AX nodes (row, cell, name). Count it once and never
  // pick an index on the user's behalf.
  const latest = latestStateByPid.get(targetPID)
  const options = observeOptionsByPid.get(targetPID) ?? DEFAULT_OBSERVE
  let stateId = latest && latest === lastStateId && snapshots.has(latest) ? latest : (await observeApp(targetPID, appName, options)).stateId
  let matches = matchingItems(snapshots.get(stateId)!, targets, finder)
  if (finder && !matches.length && (options.maxDepth < 12 || options.maxNodes < 800)) {
    // A small model-facing observation can omit a row that Finder can still select.
    stateId = (await observeApp(targetPID, appName, {
      maxDepth: Math.max(options.maxDepth, DEEP_OBSERVE.maxDepth), maxNodes: Math.max(options.maxNodes, DEEP_OBSERVE.maxNodes),
    })).stateId
    matches = matchingItems(snapshots.get(stateId)!, targets, finder)
  }
  if (matches.length > 1) refuseItem("ambiguous_item", "press_key", policy)
  const match = matches[0]
  if (!match || !matchesItemName(match.label, name)) {
    throw new Error("item_not_found: The named item is not in this view. Look in the location the user gave; if it is still missing, report that.")
  }
  return { policy, app, finder, stateId, item: match.item, label: match.label }
}

type ItemMode = "edit" | "default" | "preview"
type ItemWindow = { pid: number; windowId?: number; title?: string; owner?: string; focused: true }

async function knownWindowIds(): Promise<Set<number> | undefined> {
  if (process.platform !== "darwin") return undefined
  const result = await bridge.call<{ windowIds: number[] }>("window_ids").catch(() => undefined)
  return result ? new Set(result.windowIds) : undefined
}

function rememberOpenedWindow(window: ItemWindow, existing?: Set<number>) {
  if (existing && window.windowId && window.title && !existing.has(window.windowId)) {
    const title = shieldWindowTitle(window.title)?.replace(/\s+/g, " ")
    if (title) taskOpenedWindows.set(window.windowId, { pid: window.pid, title })
  }
}

async function findOpenWindow(policy: Policy, name: string, mode: ItemMode, pid?: number, fileURL?: string): Promise<ItemWindow | undefined> {
  requireCurrentTask(policy)
  if (humanBusy) throw new Error(`Paused: ${humanBusy}. Wait for the user before verifying the result.`)
  const owner = pid ?? (await bridge.call<{ pid?: number }>("frontmost_app")).pid
  if (!owner) return undefined
  const app = await appForPid(owner)
  const inspect = loadPolicy().grants.some((grant) => appMatches(grant.app, app))
  requireCurrentTask(policy)
  const result = await bridge.call<Partial<ItemWindow>>("item_window", { name, mode, pid: owner, fileURL, inspect })
  requireCurrentTask(policy)
  if (result.focused !== true || result.pid !== owner) return undefined
  return { ...result, pid: owner, focused: true, owner: maskSecrets(result.owner ?? ""), title: shieldWindowTitle(result.title) }
}

async function waitForOpenWindow(policy: Policy, name: string, mode: ItemMode, timeoutMs: number, pid?: number, fileURL?: string, signal?: AbortSignal) {
  const deadline = Date.now() + Math.min(Math.max(timeoutMs, 0), MAX_WAIT_MS)
  do {
    signal?.throwIfAborted()
    const result = await findOpenWindow(policy, name, mode, pid, fileURL)
    if (result) return result
    const remaining = deadline - Date.now()
    if (remaining <= 0) return undefined
    await sleep(Math.min(150, remaining))
  } while (true)
}

async function selectNamedItem(targetPID: number, named: Awaited<ReturnType<typeof namedListItem>>, selection: Awaited<ReturnType<typeof readSelection>>) {
  const { policy, finder, stateId, item } = named
  if (selection.tooMany || (selection.items?.length ?? 0) > 1) refuseItem("selection_ambiguous", "press_key", policy)
  if (selection.items?.[0]?.matchesRef) return
  requireCurrentTask(policy)
  if (finder && item.role === "AXRow" && refTarget({ stateId, ref: item.ref })?.inFinderFileList) {
    await guardedCall("ax_action", { stateId, ref: item.ref, action: "select_finder_row" })
  } else {
    // Clicking an already-selected file can enter Rename instead of selecting it.
    if (!selection.items && item.selected === true) refuseItem("selection_unverified", "press_key", policy)
    await guardedCall("click_ref", { stateId, ref: item.ref, targetPID, button: "left", count: 1 })
    await sleep(100)
  }
}

async function openNamedItem(name: string, targetPID: number, appName?: string) {
  const named = await namedListItem(name, targetPID, appName)
  const { policy, app, finder, stateId, item, label } = named
  const method = "press_key"
  const openParams = { key: "cmd+o", targetPID }
  if (policy.taskReleased) throw new Error("Screen control was released for this task. Wait for a new user message.")
  const access = decide(method, openParams, [app], policy)
  if (!access.ok) throw new Error(access.message)

  const expected = { stateId, ref: item.ref, name: label }
  const key = `${targetPID}:${label.normalize("NFC").toLowerCase()}`
  const selection = await readSelection(targetPID, expected)
  const previous = failedOpens.get(key)
  if (previous) {
    const current = await openFingerprint(targetPID, selection)
    const changed = current.screen && previous.screen && current.screen !== previous.screen
    if (!changed && current.selection === previous.selection) throw new ItemGuardError(previous.reason, true)
  }

  try {
    await selectNamedItem(targetPID, named, selection)
    const existing = finder ? await knownWindowIds() : undefined
    requireCurrentTask(policy)
    const sent = await guardedCall<Record<string, unknown>>(method, openParams, expected)
    if (sent.key !== openParams.key) return withBudget(sent)
    failedOpens.delete(key)
    // Keep the existing Open receipt even if the system default takes too long to verify.
    const window = existing ? await waitForOpenWindow(policy, label, "default", 1200) : undefined
    if (window) {
      rememberOpenedWindow(window, existing)
      const owner = await appForPid(window.pid)
      if (policy.grants.some((grant) => appMatches(grant.app, owner))) clearWorkingState(window.pid)
    }
    return withBudget({ ...sent, openSent: { name: label }, ...(window ? { window } : {}) })
  } catch (error) {
    const reason = error instanceof ItemGuardError ? error.reason
      : error instanceof Error ? error.message.split(":", 1)[0] : undefined
    if (reason === "selection_unverified" || reason === "selection_changed" || reason === "selection_ambiguous") {
      const current = await readSelection(targetPID, expected).catch(() => selection)
      failedOpens.set(key, { ...await openFingerprint(targetPID, current), reason })
    }
    throw error
  }
}

server.registerTool(
  "computer_press",
  {
    description:
      "Press a control by its visible name, such as a button, menu bar item, menu item, tab, sidebar item or swatch (\"New Note\", \"Format\", \"Table\", \"Appearance\"). Searches the app's window controls and menu bar from the latest observation, so no stateId or ref is needed. Reports what changed and which control it pressed (ref, role, title). If controls of different roles share the name, it lists them instead of picking one: pass `role` or `index`. For a named file or list item, `open: true` sends Open only after verifying the live selection. Observe where the item should open to confirm.",
    inputSchema: {
      name: z.string().describe("The control's visible name, e.g. Save, Table, Appearance."),
      pid: z.number().int().optional().describe("The app's pid. Default: the app observed last."),
      appName: z.string().optional(),
      role: z.string().optional().describe("Narrow by role, e.g. AXButton."),
      index: z.number().int().optional().describe("Which match, from the list returned when several share the name."),
      open: z.boolean().optional().describe("Verify and open a uniquely named list item. `index` and `role` only apply to controls."),
    },
  },
  async ({ name, pid, appName, role, index, open }) => {
    try {
      const target = pid ?? (appName ? await resolvePid(appName) : lastObservedPid)
      if (!target) throw new Error("Nothing observed yet. Pass pid or appName.")
      if (open) return await asOneStep(() => openNamedItem(name, target, appName))
      const wanted = name.trim().toLowerCase()
      const find = (view: TreeNode[]) => {
        const named = (node: TreeNode) =>
          [node.title, node.description, node.value]
            .filter((value): value is string => typeof value === "string" && value !== HIDDEN)
            .map((value) => value.trim().toLowerCase())
        const candidates = view.filter((node) => !role || node.role === role)
        const exact = candidates.filter((node) => named(node).some((value) => value === wanted))
        const pool = exact.length ? exact : candidates.filter((node) => named(node).some((value) => value.includes(wanted)))
        // Prefer controls over plain text, in a fixed role order.
        const rank = (node: TreeNode) => {
          const at = PRESSABLE.indexOf(node.role)
          return at < 0 ? PRESSABLE.length : at
        }
        return pool.filter((node) => node.ref).sort((a, b) => rank(a) - rank(b))
      }
      const latest = latestStateByPid.get(target)
      let stateId = latest
      const searchable = (id: string | undefined) =>
        skeletonNodes((id ? snapshots.get(id)?.nodes : undefined) ?? [])
      let matches = latest ? find(searchable(latest)) : []
      if (!matches.length) {
        const fresh = await insideWait.run(true, () => observeApp(target, appName, observeOptionsByPid.get(target) ?? DEFAULT_OBSERVE))
        stateId = fresh.stateId
        matches = find(searchable(fresh.stateId))
      }
      if (!matches.length || !stateId) return failure(`No control named "${name}" in this app. Observe it and use a ref, or try another name.`)
      const pressableMatches = matches.filter((node) => PRESSABLE.includes(node.role))
      const pool = pressableMatches.length ? pressableMatches : matches
      const roles = [...new Set(pool.map((node) => node.role))]
      const candidates = () => JSON.stringify(
        pool.slice(0, 10).map((node, at) => ({
          index: at, ref: node.ref, role: node.role,
          ...(node.title ? { title: node.title } : node.description ? { description: node.description } : {}),
        })),
      )
      // Never pick one silently when different kinds of controls share the name.
      if (index === undefined && roles.length > 1) {
        return failure(
          `${pool.length} controls named "${name}" match different roles (${roles.join(", ")}). Call again with role or index: ${candidates()}`,
        )
      }
      const top = pool.filter((node) => node.role === pool[0].role)
      if (index === undefined && top.length > 1) {
        return failure(`${top.length} controls are named "${name}". Call again with index: ${candidates()}`)
      }
      const chosen = index === undefined ? top[0] : pool[index]
      if (!chosen) return failure(`No match at index ${index}.`)
      const params = { stateId, ref: chosen.ref, action: "press" }
      const result = await guardedCall<Record<string, unknown>>("ax_action", params)
      const label = chosen.title || chosen.description || chosen.value
      const matchInfo = { name, ref: chosen.ref, role: chosen.role,
        ...(typeof label === "string" && label ? { title: label.slice(0, 80) } : {}),
        ...(pool.length > 1 ? { matches: pool.length } : {}) }
      return withChanges({ ...result, pressed: matchInfo }, params)
    } catch (error) {
      return failure(error)
    }
  },
)

async function openItemInApp(name: string, mode: ItemMode, appName: string | undefined, sourcePID: number, timeoutMs: number, signal: AbortSignal) {
  const start = loadPolicy()
  if (mode === "preview") {
    const app = await appForPid(sourcePID)
    if (!isFinder(app)) throw new Error("Preview the named file from its folder in Finder.")
    const access = decide("open_item_in_app", {}, [app], start)
    if (!access.ok) throw new Error(access.message)
    if (!namesTarget(name, taskScope(start.task, start.targets, start.clarifiedTargets))) refuseItem("unnamed_list_item", "open_item_in_app", start)
    if (!start.dryRun && !(await bringForward(sourcePID))) throw new Error("Finder did not become frontmost. Focus the Finder folder before previewing.")
    const previous = activePreview
    if (!start.dryRun && previous?.pid === sourcePID && matchesItemName(previous.name, name)) {
      const alreadyOpen = await findOpenWindow(start, previous.name, mode, sourcePID, previous.fileURL)
      if (alreadyOpen?.windowId === previous.windowId) {
        clearWorkingState(sourcePID)
        return { opened: true, verified: true, name: previous.name, mode, app: "Quick Look", window: alreadyOpen }
      }
    }
  }
  const named = await namedListItem(name, sourcePID)
  const { policy, stateId, item, label } = named
  requireCurrentTask(start)
  const identifier = mode === "preview" ? undefined : appName ?? (mode === "edit" ? "TextEdit" : undefined)
  const expected = { stateId, ref: item.ref, name: label }
  await selectNamedItem(sourcePID, named, await readSelection(sourcePID, expected))
  const params = { stateId, ref: item.ref, targetPID: sourcePID, name: label, mode, ...(identifier ? { appName: identifier } : {}) }
  const existing = mode !== "preview" && !policy.dryRun ? await knownWindowIds() : undefined
  type OpenReceipt = { opened?: boolean; dryRun?: boolean; app?: string; pid?: number; fileURL?: string; dispatchedVia?: string }
  let opened: OpenReceipt
  requireCurrentTask(policy)
  try {
    opened = await guardedCallOnce("open_item_in_app", params, expected, signal)
  } catch (error) {
    if (!identifier || !/not approved/.test(error instanceof Error ? error.message : String(error))) throw error
    if (!(await approveAppForSession(identifier))) throw error
    opened = await guardedCallOnce("open_item_in_app", params, expected, signal)
  }
  if (opened.dryRun) return { dryRun: true, opened: false, verified: false }
  if (!opened.opened) throw new Error("The open request was not dispatched.")

  const destination = mode === "preview" ? sourcePID : opened.pid
  const menuPreview = mode === "preview" && opened.dispatchedVia === "finder_quick_look_menu"
  const wait = Math.min(Math.max(timeoutMs, 0), MAX_WAIT_MS)
  const deadline = Date.now() + wait
  let window = await waitForOpenWindow(policy, label, mode, menuPreview ? Math.min(wait, 800) : wait, destination, opened.fileURL, signal)
  if (!window && menuPreview && Date.now() < deadline) {
    requireCurrentTask(policy)
    // The native fallback rechecks this exact ref and sends Space only if no panel is already open.
    const fallback = await guardedCallOnce<OpenReceipt>("open_item_in_app", {
      ...params, quickLookSpace: true, expectedFileURL: opened.fileURL,
    }, expected, signal)
    if (!fallback.opened) throw new Error("The Quick Look fallback was not dispatched.")
    opened = { ...opened, ...fallback }
    window = await waitForOpenWindow(policy, label, mode, deadline - Date.now(), destination, opened.fileURL, signal)
  }
  if (!window) {
    throw new Error(`The ${mode === "preview" ? "Quick Look" : "Open"} request was sent, but the named result was not verified in front. Check the current window or any dialog before retrying.`)
  }
  if (mode !== "preview") rememberOpenedWindow(window, existing)
  else if (window.windowId) activePreview = { pid: sourcePID, name: label, windowId: window.windowId, fileURL: opened.fileURL }
  const owner = await appForPid(window.pid)
  if (loadPolicy().grants.some((grant) => appMatches(grant.app, owner))) clearWorkingState(window.pid)
  return { opened: true, verified: true, name: label, mode, app: opened.app ?? window.owner, window,
    ...(opened.dispatchedVia ? { dispatchedVia: opened.dispatchedVia } : {}) }
}

server.registerTool(
  "computer_click_ref",
  {
    description:
      "Click the center of an AX element by ref, using its real frame. For controls that ignore AXPress.",
    inputSchema: {
      stateId: z.string().optional().describe("Screen id; leave out to use the latest screen."),
      ref: z.string().describe("Element id from the latest screen, e.g. e12."),
      button: z.enum(["left", "right", "middle"]).default("left"),
      count: z.number().int().default(1),
      modifiers: z.array(z.string()).default([]),
      targetPID: z.number().int().optional(),
    },
  },
  async ({ stateId, ref, button, count, modifiers, targetPID }) => {
    try {
      const params = { stateId, ref, button, count, modifiers, targetPID }
      return withChanges(await guardedCall("click_ref", params), params)
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_open_item",
  {
    description:
      "Open a uniquely named file from its Finder folder. Use 'edit' for TextEdit, 'preview' for Finder Quick Look, or 'default' for the user's usual app. For edit/default, appName chooses another app. Success requires the named result window to be verified in front.",
    inputSchema: {
      name: z.string().describe("The exact filename or item name the user gave."),
      mode: z.enum(["edit", "preview", "default"]).default("default"),
      appName: z.string().optional().describe("App name or bundle id, e.g. TextEdit or Preview."),
      pid: z.number().int().optional().describe("Pid of the app holding the item, usually Finder."),
      timeoutMs: z.number().int().default(5000).describe("How long to wait for the destination window."),
    },
  },
  async ({ name, mode, appName, pid, timeoutMs }, { signal }) => {
    try {
      const source = pid ?? await resolvePid("Finder")
      return await asOneStep(async () => withBudget(await openItemInApp(name, mode, appName, source, timeoutMs, signal)))
    } catch (error) {
      return failure(error)
    }
  },
)

const documentCheck = z.strictObject({
  windowId: windowIdSchema,
  name: z.string().min(1).optional().describe("Optional document name for the receipt; verification is bound to windowId."),
  includes: z.array(z.string().min(1).max(2000)).max(12).default([]).describe("Exact text to verify in the document."),
  table: z.array(z.array(z.string())).optional().describe("Exact table rows and cell text to verify in the document."),
  requireSaved: z.boolean().default(true).describe("Require the app to report the document as saved. If the app cannot report save state (for example an autosaved or untitled document), verified content is accepted."),
}).refine(({ includes, table }) => includes.length > 0 || !!table?.length, {
  message: "Provide includes or table so the result content is actually verified.",
})

async function verifyDocument(document: z.output<typeof documentCheck>, policy: Policy) {
  const { pid, app, token } = await windowTools.resolveWindowTarget(document.windowId, policy)
  if (!token) throw new Error("The document must be open in an approved app with an accessible window.")
  const access = decide("activate_app", {}, [app], policy)
  if (!access.ok) throw new Error(access.message)
  requireCurrentTask(policy)
  const result = await bridge.call<{ saved: boolean | null; matches: boolean[]; readable?: boolean }>("document_status", {
    windowId: document.windowId, windowToken: token,
    ...(document.name ? { name: document.name } : {}), includes: document.includes,
  })
  requireCurrentTask(policy)
  const textRequested = document.includes.length > 0
  const textMatched = result.matches.length === document.includes.length && result.matches.every(Boolean)
  let tableMatched = true
  let tableNodes: Parameters<typeof tableMatches>[0] = []
  if (document.table) {
    const state = await bridge.call<{ nodes?: Parameters<typeof tableMatches>[0] }>("get_app_state", {
      pid, maxDepth: 20, maxNodes: 2000, scratch: true,
    })
    requireCurrentTask(policy)
    tableNodes = state.nodes ?? []
    tableMatched = tableMatches(tableNodes, document.table)
  }
  // Per-check statuses: a check the app cannot answer is "unknown" and never fails or downgrades
  // a check that passed. Plain document text may not include cells stored as structured content.
  const missing = document.includes.filter((_, index) => result.matches[index] !== true)
  const verifiedTableText = tableMatched && document.table ? document.table.flat().join("\n").toLowerCase() : ""
  const missingInStructured = !!verifiedTableText && missing.length > 0 &&
    missing.every((value) => verifiedTableText.includes(value.toLowerCase()))
  const textStatus: CheckStatus | "not_requested" = !textRequested
    ? "not_requested"
    : textMatched ? "verified" : result.readable === false || missingInStructured ? "unknown" : "failed"
  const tableStatus: CheckStatus | "not_requested" = !document.table
    ? "not_requested"
    : tableMatched ? "verified" : hasTableStructure(tableNodes) ? "failed" : "unknown"
  const savedStatus: CheckStatus | "not_requested" = !document.requireSaved
    ? "not_requested" : result.saved === false ? "failed" : result.saved === true ? "verified" : "unknown"
  const checks = { text: textStatus, table: tableStatus, saved: savedStatus }
  const requested = [textStatus, tableStatus].filter((value) => value !== "not_requested")
  // An explicit unsaved state fails; an app that cannot report save state (null) does not
  // block verified content, because untitled and autosaved documents never report "saved".
  const verified = !requested.includes("failed") && savedStatus !== "failed" && requested.includes("verified")
  auditCore({ kind: "document_verification", windowId: document.windowId, saved: result.saved, textMatched, tableMatched, checks, verified, sessionID: policy.sessionID })
  return { ...(document.name ? { name: document.name } : {}), saved: result.saved, textMatched, tableMatched, checks, verified }
}

if (process.platform === "darwin") server.registerTool("computer_finish_task", {
  description: "Verify the document content (required with windowId), close only the task-opened helper windows you explicitly list, then leave the exact result window or named Quick Look preview in front. Returns per-check statuses (verified, failed, unknown); one unreadable check never fails a check that passed. On verified success screen control is released automatically (released: true); a failed verification keeps it held (released: false).",
  inputSchema: z.strictObject({
    windowId: windowIdSchema.optional().describe("Final window to leave in front."),
    preview: z.strictObject({ name: z.string().min(1), pid: z.number().int().positive().optional() }).optional()
      .describe("Instead of windowId, leave this named file in Finder Quick Look."),
    helperWindowIds: z.array(windowIdSchema).max(12).default([]).describe("Only windows that Open or Launch created for this task and can safely close. Never pass the result or a window the user already had open."),
    document: documentCheck.optional(),
  }).refine(({ windowId, preview }) => (windowId === undefined) !== (preview === undefined), { message: "Specify either windowId or preview." }),
}, async ({ windowId, preview, helperWindowIds, document }, { signal }) => {
  const closedWindowIds: number[] = []
  try {
    return await asOneStep(async () => {
      if (humanBusy) return failure(`Paused: ${humanBusy}. Wait for the user's response.`)
      const policy = loadPolicy()
      if (!policy.grants.length || policy.taskReleased) return failure("Acquire screen control before finishing a task.")
      if (policy.dryRun) return withBudget({ dryRun: true, verified: false })

      const cleanup = [...new Set(helperWindowIds)].map((id) => ({ id, expectedWindow: taskOpenedWindows.get(id) }))
      if (cleanup.some(({ id, expectedWindow }) => id === windowId || !expectedWindow)) {
        return failure("Only explicitly listed helper windows opened by this task can be closed here. Keep the result window open.")
      }
      const finderPid = preview ? preview.pid ?? await resolvePid("Finder") : undefined
      if (preview && finderPid) {
        const app = await appForPid(finderPid)
        if (!isFinder(app) || !decide("open_item_in_app", {}, [app], policy).ok ||
            !namesTarget(preview.name, taskScope(policy.task, policy.targets, policy.clarifiedTargets))) {
          return failure("The final preview must be of a named file in approved Finder.")
        }
      } else if (windowId) {
        const target = await windowTools.resolveWindowTarget(windowId, policy)
        const access = decide("window_action", { action: "focus" }, [target.app], policy)
        if (!access.ok) return failure(access.message)
        if (!target.token) return failure("The result window cannot be verified. Choose an accessible window from computer_list_windows.")
      }
      if (windowId && !document) {
        return failure("Content verification is required: pass document with windowId and includes or table. Screen control is still held.")
      }
      const checked = document && await verifyDocument(document, policy)
      if (checked && !checked.verified) {
        return { ...withBudget({ verified: false, released: false, document: checked,
          message: checked.checks.text === "failed" ? "The expected text was not verified in the named document."
            : checked.checks.table === "failed" ? "The table layout or cell contents were not verified in the named document."
              : checked.checks.saved === "failed" ? "The app reports unsaved changes in the document. Save it in the app, then verify again."
                : "No requested content check was verified in the named document." }), isError: true }
      }
      const liveIds = cleanup.length ? await knownWindowIds() : undefined
      for (const { id, expectedWindow } of cleanup) {
        requireCurrentTask(policy)
        if (expectedWindow?.closed || liveIds?.has(id) === false) {
          closedWindowIds.push(id)
          continue
        }
        const result = await windowTools.applyWindow("window_action", { windowId: id, action: "close", expectedWindow }, signal)
        if (result.outcome !== "closed") {
          return { ...withBudget({ verified: false, released: false, closedWindowIds, cleanup: result, document: checked }), isError: true }
        }
        closedWindowIds.push(id)
      }

      // Restore hidden apps before the final focus check so release doesn't disturb the result.
      requireCurrentTask(policy)
      await restoreHiddenApps(bridge)
      let focused
      if (finderPid && preview) {
        const front = await focusApp(finderPid, signal)
        if (!front.focused || front.dryRun) throw new Error("Finder did not become frontmost for the final preview.")
        const opened = await openItemInApp(preview.name, "preview", undefined, finderPid, 5000, signal)
        if ("window" in opened) focused = opened.window
      } else if (windowId) {
        const result = await windowTools.applyWindow("window_action", { windowId, action: "focus" }, signal)
        if (result.window?.focused === true && result.window.windowId === windowId) focused = result.window
      }
      requireCurrentTask(policy)
      if (!focused) throw new Error("The final window was not verified in front.")
      // Finish is the end of the task: release screen control from the shared task state so the
      // agent does not need a separate release round-trip. Grants are kept for later tasks.
      if (policy.sessionID) {
        markTaskReleased(policy.sessionID)
        revokeSession(policy.sessionID, { keepGrants: true })
      }
      return withBudget({ verified: true, released: true, window: focused, document: checked, closedWindowIds })
    })
  } catch (error) {
    return { ...withBudget({ verified: false, closedWindowIds, message: error instanceof Error ? error.message : String(error) }), isError: true }
  }
})

server.registerTool(
  "computer_wait_for_text",
  {
    description: "Poll OCR until expected text appears or a timeout elapses. Avoids manual screenshot loops.",
    inputSchema: {
      query: z.string().describe("The text to look for on screen, e.g. Appearance."),
      exact: z.boolean().default(false),
      timeoutMs: z.number().int().default(5000),
      intervalMs: z.number().int().default(250),
    },
  },
  async ({ query, exact, timeoutMs, intervalMs }) => {
    try {
      return await asOneStep(async () => {
      const deadline = Date.now() + Math.min(timeoutMs, MAX_WAIT_MS)
      let lastTexts: string[] = []
      while (Date.now() < deadline) {
        const shot = await guardedCall<{ screenshot: string; frame: { frameId: string } }>(
          "capture_display",
          { maxDimension: 1400 },
        )
        const ocr = await guardedCall<{ text: string[] }>("ocr", { frameId: shot.frame.frameId })
        lastTexts = ocr.text
        const needle = query.toLowerCase()
        if (
          ocr.text.some((value) =>
            exact ? value.toLowerCase() === needle : value.toLowerCase().includes(needle),
          )
        ) {
          const evidenceID = randomUUID()
          auditCore({
            kind: "verified",
            detail: {
              evidenceID,
              verifier: "ocr",
              app: currentApp(),
              expectedText: query,
              action: lastAction,
              choice: lastAction
                ? {
                    label:
                      typeof lastAction.params.label === "string"
                        ? lastAction.params.label
                        : undefined,
                    ref:
                      typeof lastAction.params.ref === "string" ? lastAction.params.ref : undefined,
                    method: lastAction.method,
                  }
                : undefined,
            },
          })
          return text({ found: true, text: query, frameId: shot.frame.frameId, evidenceID })
        }
        await sleep(intervalMs)
      }
      return text({ found: false, text: query, linesOnScreen: lastTexts.length })
      })
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_wait_for_window",
  {
    description: "Poll the window list until a window matching title/owner appears.",
    inputSchema: {
      titleContains: z.string().optional(),
      ownerContains: z.string().optional(),
      timeoutMs: z.number().int().default(5000),
      intervalMs: z.number().int().default(250),
    },
  },
  async ({ titleContains, ownerContains, timeoutMs, intervalMs }) => {
    try {
      return await asOneStep(async () => {
      const deadline = Date.now() + Math.min(timeoutMs, MAX_WAIT_MS)
      const needleTitle = titleContains?.toLowerCase() ?? ""
      const needleOwner = ownerContains?.toLowerCase() ?? ""
      while (Date.now() < deadline) {
        const result = await guardedCall<{
          windows: Array<{ windowId: number; pid: number; owner: string; title: string }>
        }>("list_windows")
        const match = result.windows.find(
          (window) =>
            (!needleTitle || window.title.toLowerCase().includes(needleTitle)) &&
            (!needleOwner || window.owner.toLowerCase().includes(needleOwner)),
        )
        if (match) return text({ found: true, window: match })
        await sleep(intervalMs)
      }
      return text({ found: false, titleContains, ownerContains })
      })
    } catch (error) {
      return failure(error)
    }
  },
)

registerRecordingTools({ server, bridge, guardedCall, text, failure, currentScope })
registerMemoryTools({ server, bridge, text, failure })

server.registerTool(
  "computer_handoff_browser",
  {
    description:
      "Hand a web-page task to a browser MCP such as Playwright MCP. Computer use is view-only for browsers: call this instead of clicking or typing in a browser window. Returns a typed handoff signal; it never touches the browser.",
    inputSchema: {
      task: z.string().describe("The web task, in the user's words."),
      url: z.string().optional().describe("Starting URL, if known."),
    },
  },
  async ({ task, url }) => {
    const signal = browserHandoff(task, url)
    // Task text may be sensitive: log only that a handoff happened.
    auditCore({ kind: "handoff", target: signal.handoff, taskLength: task.length, hasUrl: !!url })
    return text(signal)
  },
)

const COORDINATE_KEYS = ["x", "y", "x1", "y1", "x2", "y2", "width", "height"]

server.registerTool(
  "computer_batch",
  {
    description:
      "Run an ordered sequence of actions with in-call waits. Stops at the first failure. Supports retry with optional frame refresh.",
    inputSchema: {
      steps: z.array(
        z.object({
          method: z.string().describe("A helper method: click_ref, ax_action, type_text, press_key, scroll, click, wait."),
          params: z.record(z.string(), z.unknown()).optional(),
          waitBefore: z.number().int().optional().describe("Milliseconds to wait before this step."),
          waitAfter: z.number().int().optional().describe("Milliseconds to wait after this step."),
        }),
      ),
      retry: z
        .object({
          count: z.number().int().default(0),
          on: z.array(z.string()).default([]).describe("Error substrings that trigger a retry, e.g. ['stale', 'not_found']."),
          refresh: z.boolean().default(false).describe("Re-capture a screenshot and swap frameId before retrying."),
        })
        .optional(),
    },
  },
  async ({ steps, retry }) => {
    try {
      const validated = validateSteps(steps)
      const capped = limitsFor(budgetFor(loadPolicy().sessionID))
      const budget = new StepBudget(capped.steps, capped.time)
      const results: Array<Record<string, unknown>> = []
      const attempts = 1 + (retry?.count ?? 0)

      for (const step of validated) {
        budget.check()
        if (step.waitBefore) await sleep(step.waitBefore)

        const params: Record<string, unknown> = { ...(step.params ?? {}) }
        let result: Record<string, unknown> = {}
        let succeeded = false
        let lastError: unknown

        for (let attempt = 1; attempt <= attempts; attempt++) {
          try {
            if (step.method === "wait") {
              const ms = Number(params.ms ?? 100)
              await sleep(ms)
              result = { waitedMs: ms }
            } else {
              result = await guardedCall<Record<string, unknown>>(step.method, params)
            }
            succeeded = true
            break
          } catch (error) {
            lastError = error
            const message = error instanceof Error ? error.message : String(error)
            const retryable = (retry?.on ?? []).some((code) =>
              message.toLowerCase().includes(code.toLowerCase()),
            )
            if (!retryable || attempt === attempts) break
            if (retry?.refresh && typeof params.frameId === "string") {
              // Pixel coordinates were planned against the old frame. Moving them onto a
              // fresh frame could click a different element, so re-planning is required.
              if (COORDINATE_KEYS.some((key) => key in params)) {
                lastError = new Error(
                  `${message} (not retried: this step uses pixel coordinates from the old frame; capture a new screenshot and re-plan)`,
                )
                break
              }
              const fresh = await guardedCall<{ frame: { frameId: string } }>("capture_display", {
                maxDimension: 1400,
              })
              params.frameId = fresh.frame.frameId
            }
            await sleep(100)
          }
        }

        if (!succeeded) throw lastError
        results.push({ method: step.method, ok: true, attempts, result: shieldResult(step.method, result, currentScope()) })
        if (step.waitAfter) await sleep(step.waitAfter)
      }

      const lastInput = [...validated].reverse().find((step) => INPUT_METHODS.has(step.method))
      return lastInput
        ? withChanges({ stepsUsed: budget.used, results }, lastInput.params ?? {})
        : text({ stepsUsed: budget.used, results })
    } catch (error) {
      return failure(error)
    }
  },
)

await server.connect(new StdioServerTransport())
