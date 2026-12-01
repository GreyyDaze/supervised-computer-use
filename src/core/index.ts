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
  getObservation,
  hash,
  loadExperiences,
  memoryStats,
  recall,
  recordNegative,
  rememberFromEvidence,
  scrubParams,
  setObservation,
  summarize,
  compact as compactMemory,
  forget as forgetMemory,
  type AppRef,
} from "../memory/index.ts"
import { SessionBudget, StepBudget, Watchdog, sleep, validateSteps } from "./limits.ts"
import {
  APP_METHODS,
  INPUT_METHODS,
  PROTECTED_SETTINGS_MESSAGE,
  SETTINGS_BUNDLE,
  SIDE_EFFECT_METHODS,
  appMatches,
  appsToHide,
  auditCore,
  browserHandoff,
  decide,
  findingsText,
  hasRedacted,
  isGated,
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
import { revokeSession } from "../policy/index.ts"
import { askHuman, decideAction, loadMode, type GateDecision, type GateInput, type GateTarget } from "./gate.ts"

const bridge = new NativeBridge()
const server = new McpServer({ name: "computer-use-core", version: "0.1.0" })

const maxSteps = Number(process.env.COMPUTER_USE_MAX_STEPS ?? 40)
const timeoutMs = Number(process.env.COMPUTER_USE_TIMEOUT_MS ?? 300_000)
const sessionBudget = new SessionBudget(maxSteps, timeoutMs)
/** Inside a wait tool, its polls are free: the wait itself was charged once. */
const insideWait = new AsyncLocalStorage<true>()
/** Charge one step for a wait tool, then run its polls without charging each one. */
function asOneStep<T>(run: () => Promise<T>): Promise<T> {
  sessionBudget.check()
  return insideWait.run(true, run)
}
const watchdog = new Watchdog()
let lastAction: { method: string; params: Record<string, unknown> } | undefined

// stateId -> pid of the app the AX snapshot belongs to. AX actions act on that
// app directly, whatever is frontmost, so the gate must check it.
const stateApps = new Map<string, number>()
/** Role and visible text of each ref in recent observations (for the protected-settings check). */
const stateRefs = new Map<string, Map<string, RefInfo>>()

type AXNode = {
  ref?: string; role?: string; subrole?: string; title?: string; description?: string; value?: string
  enabled?: boolean; selected?: boolean; children?: string[]
}

/** Each ref's role and text (its own title/description/value, else the first text below it), its
 *  parents' roles (nearest first) and its flags: what the safety gate needs. */
type RefInfo = { role?: string; subrole?: string; text?: string; inSidebar?: boolean; ancestors?: string[]; enabled?: boolean; selected?: boolean }

function indexRefs(nodes: AXNode[]): Map<string, RefInfo> {
  const byRef = new Map(nodes.filter((node) => node.ref).map((node) => [node.ref as string, node]))
  const parent = new Map<string, AXNode>()
  for (const node of nodes) for (const child of node.children ?? []) parent.set(child, node)
  const underOutline = (ref: string) => {
    for (let up = parent.get(ref); up; up = up.ref ? parent.get(up.ref) : undefined) if (up.role === "AXOutline") return true
    return false
  }
  const ownText = (node: AXNode) => node.title || node.description || node.value || undefined
  const textOf = (node: AXNode, depth = 0): string | undefined => {
    const own = ownText(node)
    if (own || depth > 3) return own
    for (const child of node.children ?? []) {
      const found = byRef.get(child)
      const text = found && textOf(found, depth + 1)
      if (text) return text
    }
    return undefined
  }
  const ancestors = (ref: string) => {
    const roles: string[] = []
    for (let up = parent.get(ref); up && roles.length < 40; up = up.ref ? parent.get(up.ref) : undefined) roles.push(up.role ?? "unknown")
    return roles
  }
  return new Map([...byRef].map(([ref, node]) => [ref, {
    role: node.role,
    subrole: node.subrole,
    text: textOf(node),
    inSidebar: underOutline(ref),
    ancestors: ancestors(ref),
    ...(node.enabled === false ? { enabled: false } : {}),
    ...(node.selected ? { selected: true } : {}),
  }]))
}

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
  // targetPID posts events to that process only; otherwise input goes to the frontmost app.
  const inputTarget = () => (targetPID ? appForPid(targetPID) : frontmostApp())
  switch (method) {
    case "ax_action": {
      const owner = stateOwner(params)
      return owner ? [await appForPid(owner)] : []
    }
    case "click_ref": {
      const owner = stateOwner(params)
      return owner ? [await appForPid(owner), await inputTarget()] : []
    }
    case "launch_app":
      return typeof params.identifier === "string" ? [await appForIdentifier(params.identifier)] : []
    case "activate_app": {
      const pid = pidParam(params, "pid")
      return pid ? [await appForPid(pid)] : []
    }
    default:
      return INPUT_METHODS.has(method) ? [await inputTarget()] : []
  }
}

// ---------------------------------------------------------------------------
// Session lifecycle: arm the global Esc stop, hide other apps, restore on end.
// ---------------------------------------------------------------------------

const HIDE_OTHERS = process.env.COMPUTER_USE_HIDE_OTHERS !== "0"
let activeSessionKey: string | undefined
let stoppedSessionKey: string | undefined
let hiddenPids: number[] = []

/** First gated call of a newly approved session: resume input, arm Esc, hide other apps. */
async function beginSession(policy: Policy): Promise<void> {
  const key = sessionKey(policy)
  if (!key || key === activeSessionKey) return
  await endSession("new_session")
  activeSessionKey = key
  let escStop: unknown = "skipped_in_dry_run"
  if (!policy.dryRun) {
    try {
      await bridge.call("resume")
      escStop = await bridge.call("set_stop_armed", { armed: true })
    } catch (error) {
      escStop = { error: error instanceof Error ? error.message : String(error) }
    }
  }
  let hidden: number[] = []
  // Dry-run promises no desktop changes, so it does not hide apps either.
  if (HIDE_OTHERS && !policy.dryRun) {
    try {
      // The host is the terminal/IDE the agent runs in (several when the agent runs in a background service).
      const host = await bridge.call<{ pid?: number; apps?: Array<{ pid: number }> }>("host_app")
      const hostPids = host.apps?.map((app) => app.pid) ?? (host.pid === undefined ? [] : [host.pid])
      const list = await bridge.call<{ apps: Array<AppInfo & { pid: number }> }>("list_apps")
      const result = await bridge.call<{ hidden: number[] }>("hide_apps", {
        pids: appsToHide(list.apps, policy.grants, hostPids),
      })
      hidden = result.hidden
    } catch (error) {
      auditCore({ kind: "error", method: "hide_apps", message: error instanceof Error ? error.message : String(error) })
    }
  }
  hiddenPids = hidden
  auditCore({ kind: "session_start", sessionID: policy.sessionID, hiddenApps: hidden.length, escStop })
}

/** Disarm Esc and bring back every app this session hid. */
async function endSession(reason: string): Promise<void> {
  if (!activeSessionKey) return
  activeSessionKey = undefined
  const pids = hiddenPids
  hiddenPids = []
  if (bridge.running) {
    await bridge.call("set_stop_armed", { armed: false }).catch(() => undefined)
    if (pids.length) await bridge.call("unhide_apps", { pids }).catch(() => undefined)
  }
  auditCore({ kind: "session_end", reason, restoredApps: pids.length })
}

/** The user pressed Esc: the helper has already blocked input. End the session
 *  for good: revoke its grants and lock so nothing runs until a new approval. */
bridge.onEvent = (event) => {
  if (event.event !== "user_stop") return
  const policy = loadPolicy()
  stoppedSessionKey = sessionKey(policy) ?? activeSessionKey
  if (policy.sessionID) revokeSession(policy.sessionID)
  auditCore({ kind: "user_stop", sessionID: policy.sessionID, at: event.at })
  void endSession("user_stop")
}

// Notice a release (computer_ctl_release, CLI --release, lock expiry) and restore hidden apps.
const sessionWatcher = setInterval(() => {
  if (!activeSessionKey) return
  if (sessionKey(loadPolicy()) !== activeSessionKey) void endSession("session_released")
}, 1500)
sessionWatcher.unref()

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void endSession("server_exit").finally(() => process.exit(0))
  })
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

async function guardedCall<T>(method: string, rawParams: Record<string, unknown> = {}): Promise<T> {
  if (method !== "ax_action" || !isPress(rawParams)) return guardedCallOnce<T>(method, rawParams)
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

async function guardedCallOnce<T>(method: string, rawParams: Record<string, unknown> = {}): Promise<T> {
  // While the human answers a dialog or types a secret, nothing runs: no input, no screenshots.
  if (humanBusy) {
    throw new Error(`Paused: ${humanBusy}. Wait for your previous call to return; do not take screenshots or act meanwhile.`)
  }
  if (!insideWait.getStore()) sessionBudget.check()
  if (watchdog.stuck) {
    throw new Error(
      "Stuck detected: the same action failed three times in a row. Stop and report progress; do not keep retrying.",
    )
  }

  const params = await clickInFrontWhenPossible(method, confinePaths(method, rawParams))
  const policy = loadPolicy()
  let inputApp: AppInfo | undefined
  if (isGated(method)) {
    const targets = await targetsFor(method, params)
    const decision = decide(method, params, targets, policy)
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
    const key = sessionKey(policy)
    if (key && key === stoppedSessionKey) {
      throw new Error("stopped_by_user: the user pressed Esc. Ask the user to approve a new session.")
    }
    if (INPUT_METHODS.has(method) || APP_METHODS.has(method)) await beginSession(policy)
    // Safety gate v2: one decision per input action, from the live screen.
    if (INPUT_METHODS.has(method)) {
      const handled = await gateAction(method, params, targets, inputApp, policy)
      if (handled) return handled as T
    }
  }
  // Who approved the app this call reaches, for the audit receipt.
  const approvedVia = inputApp
    ? policy.grants.find((grant) => appMatches(grant.app, inputApp as AppInfo))?.approvedVia
    : undefined

  if (INPUT_METHODS.has(method) && inputApp) {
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
    const result = await bridge.call<T>(method, params)
    if (method === "get_app_state") {
      const stateId = (result as { stateId?: unknown }).stateId
      const pid = pidParam(params, "pid")
      if (typeof stateId === "string" && pid) {
        stateApps.set(stateId, pid)
        lastStateId = stateId
        if (stateApps.size > 100) stateApps.delete(stateApps.keys().next().value ?? "")
        const nodes = (result as { nodes?: unknown }).nodes
        if (Array.isArray(nodes)) {
          stateRefs.set(stateId, indexRefs(nodes as AXNode[]))
          if (stateRefs.size > 20) stateRefs.delete(stateRefs.keys().next().value ?? "")
        }
      }
    }
    if (INPUT_METHODS.has(method)) lastAction = { method, params: scrubParams(params) }
    watchdog.record(method, true)
    auditCore({
      kind: "tool",
      method,
      params: redactParams(params),
      app: inputApp?.name,
      sessionID: policy.sessionID,
      approvedVia,
    })
    return result
  } catch (error) {
    watchdog.record(method, false)
    auditCore({ kind: "error", method, message: error instanceof Error ? error.message : String(error) })
    throw error
  }
}

// ---------------------------------------------------------------------------
// Safety gate v2 wiring: gather facts from the helper, decide, ask the human, log the verdict.
// ---------------------------------------------------------------------------

let humanBusy: string | undefined

type ElementInfo = {
  found?: boolean; focused?: boolean; pid?: number; role?: string; subrole?: string; title?: string; description?: string
  placeholder?: string; value?: string; enabled?: boolean; ancestors?: string[]; defaultButton?: string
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

/** Facts for one action. Reads only what this action needs. */
async function gateFacts(method: string, params: Record<string, unknown>, targets: AppInfo[]): Promise<Omit<GateInput, "mode">> {
  let target: GateTarget | undefined
  let pid: number | undefined = pidParam(params, "targetPID")
  if (method === "click_ref" || method === "ax_action") {
    const info = refTarget(params)
    target = info?.role ? { role: info.role, subrole: info.subrole, text: info.text, ancestors: info.ancestors, enabled: info.enabled } : undefined
    pid ??= stateOwner(params)
  } else if (method === "click" || method === "drag") {
    const x = method === "drag" ? params.x1 : params.x
    const y = method === "drag" ? params.y1 : params.y
    const info = await bridge.call<ElementInfo>("element_at_point", { frameId: params.frameId, x, y }).catch(() => undefined)
    target = toTarget(info)
    pid ??= info?.pid
  } else if (method === "type_text" || method === "press_key") {
    const info = await bridge.call<ElementInfo>("focused_element").catch(() => undefined)
    target = toTarget(info)
    pid ??= info?.pid
  }
  const facts: Omit<GateInput, "mode"> = { method, params, target }
  if (targets.some(isSystemSettings)) {
    facts.inSettings = true
    facts.settingsPage = (await settingsPage()) ?? null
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
    default: return method.replace("_ref", "")
  }
}

function denyMessage(decision: GateDecision): string {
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
): Promise<Record<string, unknown> | undefined> {
  const mode = loadMode()
  const facts = await gateFacts(method, params, targets)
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
      const answer = await askHuman(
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
    const label = decision.label ? ` "${decision.label}"` : ""
    const answer = await askHuman(
      `The agent wants to ${actionText(method, params)}${label} in ${where}.\n` +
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
  const message = error instanceof Error ? error.message : String(error)
  return { content: [{ type: "text" as const, text: `computer-use error: ${message}` }], isError: true }
}

async function resolvePid(appName?: string): Promise<number> {
  if (!appName) throw new Error("Provide either `pid` or `appName`.")
  const result = await bridge.call<{ apps: Array<{ pid: number; name: string }> }>("list_apps")
  const match = result.apps.find(
    (app) => app.name.toLowerCase() === appName.toLowerCase(),
  )
  if (!match) throw new Error(`App not running or not found: ${appName}.`)
  return match.pid
}

interface TreeNode {
  ref: string
  role: string
  title?: string
  value?: string
  children?: string[]
}

function formatTree(nodes: TreeNode[], roots: string[]): string {
  const byRef = new Map(nodes.map((node) => [node.ref, node]))
  const lines: string[] = []

  function walk(ref: string, depth: number, seen: Set<string>): void {
    if (seen.has(ref)) return
    seen.add(ref)
    const node = byRef.get(ref)
    if (!node) return
    const label = node.title || node.value || ""
    lines.push(`${"  ".repeat(depth)}${node.ref} [${node.role}] ${label}`.trimEnd())
    for (const child of node.children ?? []) walk(child, depth + 1, seen)
  }

  for (const root of roots) walk(root, 0, new Set())
  return lines.length ? lines.join("\n") : "(no accessibility elements found for this app)"
}

interface Snapshot {
  nodes: TreeNode[]
  roots: string[]
  text: string
}

// Snapshots let the server verify what changed after an action without
// relying on the model to judge whether it worked.
const snapshots = new Map<string, Snapshot>()

function snapshotKey(node: TreeNode): string {
  return `${node.role}|${node.title ?? ""}|${node.value ?? ""}`
}

function diffSnapshots(before: Snapshot, after: Snapshot) {
  const beforeKeys = new Set(before.nodes.map(snapshotKey))
  const afterKeys = new Set(after.nodes.map(snapshotKey))
  return {
    added: after.nodes.filter((node) => !beforeKeys.has(snapshotKey(node))).map(snapshotKey),
    removed: before.nodes.filter((node) => !afterKeys.has(snapshotKey(node))).map(snapshotKey),
  }
}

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

server.registerTool(
  "computer_observe",
  {
    description:
      "Read an application's accessibility tree. AX-first perception: works without a vision model. Optionally attach a downscaled screenshot with frame metadata.",
    inputSchema: {
      pid: z.number().int().optional().describe("Process id of the app. Use this or appName."),
      appName: z.string().optional().describe("App name, e.g. TextEdit. Use this or pid."),
      maxDepth: z.number().int().default(6),
      maxNodes: z.number().int().default(300),
      includeScreenshot: z.boolean().default(false),
      maxDimension: z.number().int().optional().describe("Long edge of the downscaled screenshot, e.g. 1400."),
    },
  },
  async ({ pid, appName, maxDepth, maxNodes, includeScreenshot, maxDimension }) => {
    try {
      const resolved = pid ?? (await resolvePid(appName))
      const result = await guardedCall<{
        stateId: string
        nodes: TreeNode[]
        roots: string[]
        screenshot?: string
        frame?: Record<string, unknown>
      }>("get_app_state", {
        pid: resolved,
        maxDepth,
        maxNodes,
        includeScreenshot,
        maxDimension,
      })

      const appList = await bridge.call<{
        apps: Array<{ pid: number; name: string; bundleId?: string; version?: string }>
      }>("list_apps")
      const appInfo = appList.apps.find((entry) => entry.pid === resolved)
      const appRef: AppRef = {
        name: appName ?? appInfo?.name ?? `pid-${resolved}`,
        bundleID: appInfo?.bundleId,
        version: appInfo?.version,
      }
      setObservation(appRef, { axSignature: axSignature(result.nodes) })

      const tree = formatTree(result.nodes, result.roots)
      const findings = scanText(
        result.nodes.flatMap((node) => [node.title ?? "", node.value ?? ""]).join("\n"),
      )
      if (findings.length) auditCore({ kind: "injection", source: "ax", findings })
      snapshots.set(result.stateId, {
        nodes: result.nodes,
        roots: result.roots,
        text: `${formatTree(result.nodes, result.roots)}\n${result.nodes.flatMap((node) => [node.title ?? "", node.value ?? ""]).join("\n")}`,
      })
      if (snapshots.size > 40) snapshots.delete(snapshots.keys().next().value ?? "")

      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
        {
          type: "text",
          text: `stateId: ${result.stateId}\n${tree}${findingsText(findings)}`,
        },
      ]
      if (result.screenshot) {
        content.push({ type: "image", data: result.screenshot, mimeType: "image/png" })
        content.push({ type: "text", text: `frame: ${JSON.stringify(result.frame)}` })
      }
      return { content }
    } catch (error) {
      return failure(error)
    }
  },
)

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
      const result = await guardedCall<{ screenshot: string; frame: { frameId: string } & Record<string, unknown> }>(
        "capture_display",
        { maxDimension, displayId },
      )
      let warning = ""
      if (scanForInjection) {
        const ocr = await guardedCall<{ text: string[] }>("ocr", { frameId: result.frame.frameId })
        const app = currentApp()
        if (app) {
          setObservation(app, {
            ocrText: ocr.text.join(" ").slice(0, 4000),
            ocrHash: hash(ocr.text.join("|")),
          })
        }
        const findings = scanText(ocr.text.join("\n"))
        if (findings.length) auditCore({ kind: "injection", source: "ocr", findings })
        warning = findingsText(findings)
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
      "Act on an element from computer_observe by ref. Pass the stateId from the same observation; stale refs are rejected.",
    inputSchema: {
      stateId: z.string(),
      ref: z.string(),
      action: z.enum(["press", "set_value", "confirm"]),
      value: z.string().optional(),
    },
  },
  async ({ stateId, ref, action, value }) => {
    try {
      return text(
        await guardedCall("ax_action", { stateId, ref, action, value }),
      )
    } catch (error) {
      return failure(error)
    }
  },
)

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
      return text(await guardedCall("click", { frameId, x, y, button, count, modifiers, targetPID }))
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
      return text(await guardedCall("drag", { frameId, x1, y1, x2, y2, targetPID }))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_type",
  {
    description: "Type Unicode text at the current focus.",
    inputSchema: {
      text: z.string(),
      targetPID: z.number().int().optional().describe("Type into this process without changing focus."),
    },
  },
  async ({ text: value, targetPID }) => {
    try {
      return text(await guardedCall("type_text", { text: value, targetPID }))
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
      return text(await guardedCall("press_key", { key, targetPID }))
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
      return text(await guardedCall("scroll", { delta, targetPID }))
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
        setObservation(app, {
          ocrText: result.text.join(" ").slice(0, 4000),
          ocrHash: hash(result.text.join("|")),
        })
      }
      const findings = scanText(result.text.join("\n"))
      if (findings.length) auditCore({ kind: "injection", source: "ocr_tool", findings })
      return text({ text: result.text, findings, warning: findingsText(findings) || undefined })
    } catch (error) {
      return failure(error)
    }
  },
)

interface PointInfo {
  found: boolean
  x: number
  y: number
  role?: string
  title?: string
  description?: string
  value?: string
}

async function pointInfo(frameId: string, x: number, y: number): Promise<PointInfo> {
  return guardedCall<PointInfo>("element_at_point", { frameId, x, y })
}

function matchesExpect(info: PointInfo, expect: string): boolean {
  const needle = expect.toLowerCase()
  return [info.role, info.title, info.description, info.value].some((value) =>
    value?.toLowerCase().includes(needle),
  )
}

const gridInfo = new Map<string, { rows: number; columns: number; width: number; height: number }>()

server.registerTool(
  "computer_find_text",
  {
    description:
      "Find on-screen text by label using OCR and return its center in screenshot pixels. Text-based grounding: no pixel counting needed.",
    inputSchema: {
      frameId: z.string(),
      query: z.string(),
      exact: z.boolean().default(false),
      maxResults: z.number().int().default(5),
    },
  },
  async ({ frameId, query, exact, maxResults }) => {
    try {
      return text(await guardedCall("find_text", { frameId, query, exact, maxResults }))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_click_text",
  {
    description:
      "Click the center of a text label found by OCR. Optionally verify the AX element under that point before clicking.",
    inputSchema: {
      frameId: z.string(),
      query: z.string(),
      exact: z.boolean().default(false),
      index: z.number().int().default(0),
      expect: z.string().optional().describe("Required text in the AX element under the point."),
      button: z.enum(["left", "right", "middle"]).default("left"),
      count: z.number().int().default(1),
      modifiers: z.array(z.string()).default([]),
    },
  },
  async ({ frameId, query, exact, index, expect, button, count, modifiers }) => {
    try {
      const found = await guardedCall<{
        matches: Array<{ text: string; x: number; y: number; confidence: number }>
      }>("find_text", { frameId, query, exact, maxResults: index + 1 })
      const match = found.matches[index]
      if (!match) {
        return failure(
          `No match for "${query}". Found: ${found.matches.map((item) => item.text).join(", ") || "nothing"}.`,
        )
      }
      if (expect) {
        const info = await pointInfo(frameId, match.x, match.y)
        if (!info.found || !matchesExpect(info, expect)) {
          return failure(
            `Refusing to click: expected "${expect}" under the label, found ${JSON.stringify(info)}.`,
          )
        }
      }
      await guardedCall("click", {
        frameId, x: match.x, y: match.y, button, count, modifiers, label: match.text,
      })
      return text({ clicked: match, verified: Boolean(expect) })
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_grid",
  {
    description:
      "Overlay a labeled grid (A1, B2, ...) on a screenshot. The model picks a cell label instead of pixel coordinates.",
    inputSchema: {
      frameId: z.string(),
      rows: z.number().int().default(6),
      columns: z.number().int().default(6),
    },
  },
  async ({ frameId, rows, columns }) => {
    try {
      const result = await guardedCall<{ screenshot: string; frame: Record<string, unknown> }>(
        "grid", { frameId, rows, columns },
      )
      const frame = result.frame as { frameId: string; pixelWidth: number; pixelHeight: number }
      gridInfo.set(frame.frameId, { rows, columns, width: frame.pixelWidth, height: frame.pixelHeight })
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
  "computer_click_cell",
  {
    description: "Click the center of a labeled grid cell, e.g. 'C4', from computer_grid.",
    inputSchema: {
      frameId: z.string(),
      cell: z.string().describe("Label like A1 or C4."),
      expect: z.string().optional(),
      button: z.enum(["left", "right", "middle"]).default("left"),
      count: z.number().int().default(1),
    },
  },
  async ({ frameId, cell, expect, button, count }) => {
    try {
      const info = gridInfo.get(frameId)
      if (!info) return failure("Unknown grid frame. Call computer_grid first.")
      const parsed = cell.trim().toUpperCase().match(/^([A-Z])(\d+)$/)
      if (!parsed) return failure(`Invalid cell label "${cell}". Use A1 style labels.`)
      const column = parsed[1].charCodeAt(0) - 65
      const row = Number(parsed[2]) - 1
      if (column >= info.columns || row >= info.rows || row < 0) {
        return failure(`Cell ${cell} is outside the ${info.columns}x${info.rows} grid.`)
      }
      const x = (column + 0.5) * (info.width / info.columns)
      const y = (row + 0.5) * (info.height / info.rows)
      if (expect) {
        const below = await pointInfo(frameId, x, y)
        if (!below.found || !matchesExpect(below, expect)) {
          return failure(`Refusing to click cell ${cell}: expected "${expect}", found ${JSON.stringify(below)}.`)
        }
      }
      await guardedCall("click", { frameId, x, y, button, count, label: cell })
      return text({ clickedCell: cell, x, y })
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_verify_point",
  {
    description:
      "Read the AX element under a screenshot coordinate before clicking. Return whether it matches an expected label.",
    inputSchema: {
      frameId: z.string(),
      x: z.number(),
      y: z.number(),
      expect: z.string().optional(),
    },
  },
  async ({ frameId, x, y, expect }) => {
    try {
      const info = await pointInfo(frameId, x, y)
      return text({ ...info, matchesExpect: expect ? matchesExpect(info, expect) : undefined })
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_click_verified",
  {
    description:
      "Two-phase click: verify the element under the point matches `expect`, and only then click. Mismatches never send input.",
    inputSchema: {
      frameId: z.string(),
      x: z.number(),
      y: z.number(),
      expect: z.string(),
      button: z.enum(["left", "right", "middle"]).default("left"),
      count: z.number().int().default(1),
      modifiers: z.array(z.string()).default([]),
    },
  },
  async ({ frameId, x, y, expect, button, count, modifiers }) => {
    try {
      const info = await pointInfo(frameId, x, y)
      if (!info.found || !matchesExpect(info, expect)) {
        return failure(
          `Refusing to click: expected "${expect}" under (${x}, ${y}), found ${JSON.stringify(info)}.`,
        )
      }
      await guardedCall("click", { frameId, x, y, button, count, modifiers, label: expect })
      return text({ clicked: true, verifiedElement: info })
    } catch (error) {
      return failure(error)
    }
  },
)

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
    const diff = diffSnapshots(a, b)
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

server.registerTool(
  "computer_expect",
  {
    description: "Check an observed AX state for expected (or forbidden) text. Use after actions to verify success.",
    inputSchema: {
      stateId: z.string(),
      text: z.string().optional(),
      notText: z.string().optional(),
    },
  },
  async ({ stateId, text: expected, notText }) => {
    const snapshot = snapshots.get(stateId)
    if (!snapshot) return failure("Unknown stateId. Call computer_observe first.")
    const hasExpected = expected ? snapshot.text.toLowerCase().includes(expected.toLowerCase()) : true
    const hasForbidden = notText ? snapshot.text.toLowerCase().includes(notText.toLowerCase()) : false
    const ok = hasExpected && !hasForbidden
    const evidenceID = randomUUID()
    if (ok) {
      auditCore({
        kind: "verified",
        detail: {
          evidenceID,
          verifier: "expect",
          app: currentApp(),
          expectedText: expected,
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
    } else {
      if (lastAction) {
        recordNegative({
          app: currentApp() ?? { name: "unknown" },
          intent: expected ?? "",
          signature: actionSignature(lastAction.method, lastAction.params),
          reason: "expect_failed",
        })
      }
    }
    return text({ ok, hasExpected, hasForbidden, stateId, evidenceID: ok ? evidenceID : undefined })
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
      return text(await guardedCall("clipboard_read"))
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
    description: "Report cumulative step/time budget, stuck detector state, and active safety policy.",
    inputSchema: {},
  },
  async () => {
    const policy = loadPolicy()
    return text({
      stepsUsed: sessionBudget.used,
      maxSteps,
      stuck: watchdog.stuck,
      dryRun: policy.dryRun,
      sessionID: policy.sessionID ?? null,
      grants: policy.grants,
      sessionActive: !!activeSessionKey,
      hiddenApps: hiddenPids.length,
      escStop: bridge.running ? await bridge.call("stop_status").catch(() => null) : null,
    })
  },
)

server.registerTool(
  "computer_reset",
  {
    description: "Clear the cumulative step budget and stuck detector after reporting a stuck state.",
    inputSchema: {},
  },
  async () => {
    sessionBudget.reset()
    watchdog.reset()
    auditCore({ kind: "reset" })
    return text({ reset: true })
  },
)

server.registerTool(
  "computer_list_windows",
  {
    description: "List on-screen windows with ids, owning pid, title, and global bounds.",
    inputSchema: {},
  },
  async () => {
    try {
      return text(await bridge.call("list_windows"))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_capture_window",
  {
    description:
      "Capture a single window by windowId from computer_list_windows. Returns a frame bound to that window's origin.",
    inputSchema: {
      windowId: z.number().int(),
      maxDimension: z.number().int().optional(),
    },
  },
  async ({ windowId, maxDimension }) => {
    try {
      const result = await guardedCall<{ screenshot: string; frame: Record<string, unknown> }>(
        "capture_window",
        { windowId, maxDimension },
      )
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
  "computer_launch_app",
  {
    description: "Launch an app by bundle id or name.",
    inputSchema: {
      identifier: z.string().optional().describe("Bundle id or app name"),
      name: z.string().optional().describe("Same as identifier"),
    },
  },
  async ({ identifier, name }) => {
    try {
      const id = identifier ?? name
      if (!id) throw new Error("Pass identifier (a bundle id or app name).")
      return text(await guardedCall("launch_app", { identifier: id }))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_activate_window",
  {
    description: "Bring an app's window to the front by pid.",
    inputSchema: { pid: z.number().int() },
  },
  async ({ pid }) => {
    try {
      return text(await guardedCall("activate_app", { pid }))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_click_ref",
  {
    description:
      "Click the center of an AX element by ref, using its real frame. For controls that ignore AXPress.",
    inputSchema: {
      stateId: z.string().optional(),
      ref: z.string(),
      button: z.enum(["left", "right", "middle"]).default("left"),
      count: z.number().int().default(1),
      modifiers: z.array(z.string()).default([]),
      targetPID: z.number().int().optional(),
    },
  },
  async ({ stateId, ref, button, count, modifiers, targetPID }) => {
    try {
      return text(
        await guardedCall("click_ref", { stateId, ref, button, count, modifiers, targetPID }),
      )
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_wait_for_text",
  {
    description: "Poll OCR until expected text appears or a timeout elapses. Avoids manual screenshot loops.",
    inputSchema: {
      query: z.string(),
      exact: z.boolean().default(false),
      timeoutMs: z.number().int().default(5000),
      intervalMs: z.number().int().default(250),
    },
  },
  async ({ query, exact, timeoutMs, intervalMs }) => {
    try {
      return await asOneStep(async () => {
      const deadline = Date.now() + Math.min(timeoutMs, 30_000)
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
      return text({ found: false, text: query, saw: lastTexts })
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
      const deadline = Date.now() + Math.min(timeoutMs, 30_000)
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

server.registerTool(
  "computer_record_start",
  {
    description: "Start frame-based recording of the main display into a directory.",
    inputSchema: {
      directory: z.string().default("/tmp/computer-use-frames"),
      fps: z.number().int().default(10),
    },
  },
  async ({ directory, fps }) => {
    try {
      return text(await guardedCall("record_start", { directory, fps }))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_record_stop",
  { description: "Stop the active screen recording.", inputSchema: {} },
  async () => {
    try {
      return text(await guardedCall("record_stop"))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_record_status",
  { description: "Report whether a screen recording is active.", inputSchema: {} },
  async () => {
    try {
      return text(await bridge.call("record_status"))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_record_render",
  {
    description:
      "Render recorded PNG frames into an mp4 with ffmpeg. Use after record_stop.",
    inputSchema: { output: z.string().default("/tmp/computer-use-session.mp4") },
  },
  async ({ output }) => {
    try {
      return text(await guardedCall("record_render", { output }))
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_replay",
  {
    description:
      "Replay recorded actions from core-audit.jsonl. Dry-run by default; set confirm:true to execute. Typed text is redacted in the log and is never replayed. Every step passes the same approval gate as a live call.",
    inputSchema: {
      limit: z.number().int().default(50),
      delayMs: z.number().int().default(100),
      dryRun: z.boolean().default(true),
      confirm: z.boolean().default(false),
    },
  },
  async ({ limit, delayMs, dryRun, confirm }) => {
    try {
      const steps = readCoreAudit()
        .filter((entry) => typeof entry.method === "string")
        .slice(-Math.max(1, limit))
        .map((entry) => ({
          method: entry.method as string,
          params: (entry.params ?? {}) as Record<string, unknown>,
          ts: entry.ts,
        }))
      if (dryRun || !confirm) {
        return text({ dryRun: true, plannedSteps: steps.length, steps })
      }
      const results: Array<Record<string, unknown>> = []
      for (const step of steps) {
        if (hasRedacted(step.params)) {
          results.push({
            ...step,
            ok: false,
            error: "Typed text is not stored in the audit log, so this step cannot be replayed.",
          })
          break
        }
        try {
          const result = await guardedCall<Record<string, unknown>>(step.method, step.params)
          results.push({ ...step, ok: true, result })
        } catch (error) {
          results.push({
            ...step,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          })
          break
        }
        await sleep(delayMs)
      }
      return text({ dryRun: false, executed: results.length, results })
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_recall",
  {
    description:
      "Recall up to 3 verified past cases for this app and intent. Returns a short text block suitable for context.",
    inputSchema: {
      intent: z.string(),
      app: z.string().optional(),
      bundleID: z.string().optional(),
      appVersion: z.string().optional().describe("Override the current app version, e.g. to simulate an update."),
      k: z.number().int().default(3),
    },
  },
  async ({ intent, app, bundleID, appVersion, k }) => {
    try {
      let resolvedVersion: string | undefined
      if (app) {
        const list = await bridge.call<{
          apps: Array<{ name: string; bundleId?: string; version?: string }>
        }>("list_apps")
        resolvedVersion = list.apps.find(
          (entry) =>
            entry.name.toLowerCase() === app.toLowerCase() ||
            (bundleID && entry.bundleId === bundleID),
        )?.version
      }
      const observed = getObservation(app)
      const cases = recall(
        {
          intent,
          app,
          bundleID,
          appVersion: appVersion ?? resolvedVersion,
          fingerprint: {
            ocrText: observed?.fingerprint.ocrText,
            axSignature: observed?.fingerprint.axSignature,
          },
          k,
        },
        loadExperiences(),
      )
      return text({
        text: summarize(cases),
        cases: cases.map(({ record, score, reasons }) => ({
          app: record.app,
          intent: record.intent,
          choice: record.choice,
          score,
          reasons,
          evidenceID: record.evidenceID,
        })),
      })
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_remember",
  {
    description:
      "Write a verified experience to memory. Requires an evidenceID from computer_expect/computer_diff.",
    inputSchema: {
      intent: z.string(),
      evidenceID: z.string(),
      app: z.string().optional(),
    },
  },
  async ({ intent, evidenceID, app }) => {
    try {
      const result = rememberFromEvidence({ intent, evidenceID, app })
      if (!result.ok) return failure(new Error(result.error ?? "Memory write rejected."))
      return text({ written: true, id: result.record?.id, app: result.record?.app })
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_memory_stats",
  { description: "Report memory counts and per-app breakdown.", inputSchema: {} },
  async () => {
    try {
      return text(memoryStats())
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_memory_compact",
  { description: "Prune expired, duplicate, and over-cap memory records.", inputSchema: {} },
  async () => {
    try {
      return text(compactMemory())
    } catch (error) {
      return failure(error)
    }
  },
)

server.registerTool(
  "computer_memory_forget",
  {
    description: "Forget memory records for an app or intent. Requires confirm:true.",
    inputSchema: {
      app: z.string().optional(),
      intent: z.string().optional(),
      confirm: z.boolean().default(false),
    },
  },
  async ({ app, intent, confirm }) => {
    if (!confirm) {
      return failure(new Error("Set confirm:true to forget memory records."))
    }
    try {
      return text({ removed: forgetMemory({ app, intent }) })
    } catch (error) {
      return failure(error)
    }
  },
)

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
          method: z.string(),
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
      const budget = new StepBudget(maxSteps, timeoutMs)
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
        results.push({ method: step.method, ok: true, attempts, result })
        if (step.waitAfter) await sleep(step.waitAfter)
      }

      return text({ stepsUsed: budget.used, results })
    } catch (error) {
      return failure(error)
    }
  },
)

await server.connect(new StdioServerTransport())
