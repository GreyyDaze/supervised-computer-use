/**
 * Safety gate v2: one decision before every input action, from the live screen.
 *
 *   never      → deny          (every mode: permissions, privacy, security, accounts, payments)
 *   secret     → hand over     (every mode: the human types passwords and card numbers)
 *   skip mode  → run
 *   not a commit point → run   (typing, ordinary clicks on the app's own controls)
 *   commit point:
 *     manual   → ask the human
 *     auto     → reversible → run; irreversible or unknown → ask
 *
 * Fixed category word lists, no page or app names. Pure functions here; index.ts gathers the
 * facts from the helper and asks the human. Every verdict is logged with its evidence.
 */
import fs from "node:fs"
import path from "node:path"
import { POLICY_DATA_DIR } from "../policy/paths.ts"

export type Mode = "manual" | "auto" | "skip"
export type Region = "trusted" | "untrusted" | "unknown"
export type Reversibility = "reversible" | "irreversible" | "unknown"
export type Category = "never" | "secret" | "confirm" | "none"
export type Verdict = "run" | "ask" | "deny" | "handover"

export const MODES: Mode[] = ["manual", "auto", "skip"]

/** The element an action reaches: clicked/pressed element, or the focused one for typing. */
export interface GateTarget {
  role?: string
  subrole?: string
  /** Visible label: title, description, placeholder or nearby text. */
  text?: string
  /** Parent roles, nearest first. */
  ancestors?: string[]
  enabled?: boolean
  /** Title of the button Return would press in this window. */
  defaultButton?: string
}

export interface GateInput {
  method: string
  params: Record<string, unknown>
  mode: Mode
  /** Undefined when the element could not be read. */
  target?: GateTarget
  /** Title of the menu item a keyboard shortcut triggers. */
  keyItem?: string
  /** Whether the app has an Undo menu item (undefined: menu not readable). */
  hasUndo?: boolean
  /** System Settings: open page (title, heading or selected sidebar row) when that is the app. */
  settingsPage?: string | null
  /** True when the app is System Settings. */
  inSettings?: boolean
  /** A temporary approval for exactly one unapproved window, even in skip mode. */
  oneWindowClose?: boolean
}

export interface GateDecision {
  verdict: Verdict
  reason: string
  category: Category
  region: Region
  reversibility: Reversibility
  commitPoint: boolean
  label?: string
}

// ---------------------------------------------------------------------------
// Fixed category vocabularies (words, not page or app names)
// ---------------------------------------------------------------------------

/** Permission, privacy, security, account and payment settings: never changed by an agent. */
export const PERMISSION_WORDS =
  /privacy|security|permission|password|passkey|passcode|keychain|account|icloud|wallet|apple pay|family|screen time|accessibility|screen (& system audio )?recording|input monitoring|full disk|files (&|and) folders|automation|app management|developer tools|location services|microphone|camera|contacts|calendars|reminders|photos|homekit|speech recognition|bluetooth sharing|remote (desktop|login|management)|analytics|advertising|users|groups|touch id|lock screen|login items|sharing|firewall|filevault|profiles|device management|extensions/i

/** A switch or checkbox in any app that grants access or weakens protection. Narrower than the
 *  page words, so ordinary options ("Show all filename extensions") are not caught. */
const PERMISSION_CONTROL_WORDS =
  /privacy|security|permission|password|passkey|keychain|full disk|screen (& system audio )?recording|input monitoring|accessibility access|allow .{1,40} to control|location services|firewall|filevault|gatekeeper/i

/** Actions that move money, trade, or create accounts. */
const NEVER_ACTION_WORDS =
  /\b(buy|purchase|place (your )?order|check ?out|pay( now)?|subscribe|start (free )?trial|trade|create (an? )?account|sign up|sign in|log in|transfer money)\b/i

/** Commit actions that leave the app or cannot be taken back. */
const EXTERNAL_WORDS =
  /\b(send|post|publish|share|submit|reply|forward|upload|download|install|empty trash|erase|sign out|log out|grant access)\b/i

/** Destructive edits inside the app: reversible only when the app has Undo. */
const IN_APP_DESTRUCTIVE_WORDS = /\b(delete|remove|move to (the )?trash|discard|clear|replace|overwrite|don'?t save)\b/i

/** Labels of fields that hold secrets. */
const SECRET_WORDS =
  /password|passcode|passphrase|\bpin\b|card number|credit card|cvv|cvc|security code|expir(y|ation)|social security|\bssn\b|api key|secret|token|one[- ]time code|verification code|2fa|otp/i

/** Roles a click or press acts on (as opposed to text the user reads or types into). */
const ACTIONABLE_ROLES = new Set([
  "AXButton", "AXLink", "AXMenuItem", "AXMenuButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton",
  "AXSwitch", "AXDisclosureTriangle", "AXIncrementor", "AXSlider", "AXComboBox", "AXTab",
])

/** Controls whose change is reversed by setting the old value back. */
const SETTING_ROLES = new Set(["AXCheckBox", "AXSwitch", "AXRadioButton", "AXPopUpButton", "AXSlider", "AXIncrementor", "AXComboBox", "AXColorWell"])

const SIDEBAR_ROLES = new Set(["AXRow", "AXCell", "AXStaticText", "AXButton", "AXOutlineRow"])

const TEXT_INPUT_ROLES = new Set(["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"])

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/** Trusted: the app's own controls. Untrusted: web pages and documents (third-party content). */
export function regionOf(target: GateTarget | undefined): Region {
  if (!target?.role) return "unknown"
  const chain = [target.role, ...(target.ancestors ?? [])]
  if (chain.includes("AXWebArea") || chain.includes("AXTextArea")) return "untrusted"
  return "trusted"
}

export function isSecretField(target: GateTarget | undefined): boolean {
  if (!target) return false
  if (target.subrole === "AXSecureTextField") return true
  return !!target.role && TEXT_INPUT_ROLES.has(target.role) && !!target.text && SECRET_WORDS.test(target.text)
}

export function isSidebar(target: GateTarget | undefined): boolean {
  return !!target?.ancestors?.includes("AXOutline")
}

/** Return presses the window's default button; a shortcut triggers its menu item. */
function labelFor(input: GateInput): string | undefined {
  if (input.method === "press_key") {
    const key = String(input.params.key ?? "").toLowerCase()
    if (/^(return|enter)$/.test(key)) return input.target?.defaultButton || undefined
    return input.keyItem
  }
  if (input.method === "type_text") return undefined
  return input.target?.text
}

function isPress(input: GateInput): boolean {
  return input.method === "click" || input.method === "click_ref" ||
    (input.method === "ax_action" && typeof input.params.action === "string" && /^(ax)?press$/i.test(input.params.action))
}

export function reversibilityOf(input: GateInput, label: string | undefined): Reversibility {
  if (label && EXTERNAL_WORDS.test(label)) return "irreversible"
  if (label && IN_APP_DESTRUCTIVE_WORDS.test(label)) {
    if (input.hasUndo === undefined) return "unknown"
    return input.hasUndo ? "reversible" : "irreversible"
  }
  if (input.target?.role && SETTING_ROLES.has(input.target.role)) return "reversible"
  if (input.method === "type_text" || input.method === "scroll") return "reversible"
  // An Undo menu says nothing about clicking a link or a button in a page: unknown, so Auto asks.
  return "unknown"
}

/** The pure decision, before any human answer. */
export function decideAction(input: GateInput): GateDecision {
  const target = input.target
  const region = regionOf(target)
  const label = labelFor(input)
  const reversibility = reversibilityOf(input, label)
  const base = { region, reversibility, label: label?.slice(0, 80) }
  const result = (verdict: Verdict, reason: string, category: Category, commitPoint: boolean): GateDecision =>
    ({ verdict, reason, category, commitPoint, ...base })

  // 1. Never, in every mode.
  if (input.inSettings) {
    const page = input.settingsPage
    const protectedPage = !page || PERMISSION_WORDS.test(page)
    if (protectedPage) {
      const navigation = isPress(input) && isSidebar(target) && !!target?.role && SIDEBAR_ROLES.has(target.role) &&
        !!target.text && !PERMISSION_WORDS.test(target.text)
      if (!navigation) return result("deny", page ? `permission_page:${page.slice(0, 60)}` : "settings_page_unknown", "never", true)
    } else if (isPress(input) && isSidebar(target) && target?.text && PERMISSION_WORDS.test(target.text)) {
      // Opening a protected page is allowed only to look; that is not an agent's job either.
      return result("deny", `opens_permission_page:${target.text.slice(0, 60)}`, "never", true)
    }
  }
  if (target && region === "trusted" && target.role && SETTING_ROLES.has(target.role) && target.text && PERMISSION_CONTROL_WORDS.test(target.text)) {
    return result("deny", "permission_control", "never", true)
  }
  if (label && NEVER_ACTION_WORDS.test(label) && (isPress(input) || input.method === "press_key")) {
    return result("deny", "money_or_account_action", "never", true)
  }

  // 2. Secrets go to the human, in every mode.
  if (input.method === "edit_text" && isSecretField(target)) return result("deny", "secret_edit", "secret", true)
  if ((input.method === "type_text" || input.method === "ax_action" && input.params.action === "set_value") && isSecretField(target)) {
    return result("handover", "secret_field", "secret", true)
  }

  if (input.method === "window_action" && input.params.action === "close" && (input.mode !== "skip" || input.oneWindowClose)) {
    return result("ask", "window_close", "confirm", true)
  }
  if (input.mode === "skip") return result("run", "skip_mode", "none", false)

  // 3. Commit points.
  const confirmWord = !!label && (EXTERNAL_WORDS.test(label) || IN_APP_DESTRUCTIVE_WORDS.test(label))
  const pressing = isPress(input)
  const untrustedAction = pressing && region === "untrusted" && !!target?.role && ACTIONABLE_ROLES.has(target.role)
  const unknownTarget = pressing && region === "unknown"
  const commitPoint = (confirmWord && (pressing || input.method === "press_key")) || untrustedAction || unknownTarget
  if (!commitPoint) return result("run", "not_a_commit_point", "none", false)

  const category: Category = confirmWord ? "confirm" : "none"
  const why = confirmWord ? "commit_action" : untrustedAction ? "untrusted_region" : "unknown_target"
  if (input.mode === "manual") return result("ask", `${why}:manual_mode`, category, true)
  if (unknownTarget) return result("ask", "unknown_target", category, true)
  if (reversibility !== "reversible") return result("ask", `${why}:${reversibility}`, category, true)
  // Auto: a commit that can be undone runs; the user can take it back.
  return result("run", `${why}:reversible`, category, true)
}

// ---------------------------------------------------------------------------
// Mode: set by the human (plugin command, CLI), read by the core.
// ---------------------------------------------------------------------------

const MODE_FILE = () => path.join(POLICY_DATA_DIR, "gate-mode.json")

export function loadMode(): Mode {
  try {
    const mode = JSON.parse(fs.readFileSync(MODE_FILE(), "utf8")).mode
    return MODES.includes(mode) ? mode : "auto"
  } catch {
    return "auto"
  }
}

export function saveMode(mode: Mode): void {
  if (!MODES.includes(mode)) throw new Error(`Mode must be one of: ${MODES.join(", ")}.`)
  fs.mkdirSync(POLICY_DATA_DIR, { recursive: true })
  fs.writeFileSync(MODE_FILE(), JSON.stringify({ mode, at: new Date().toISOString() }))
}

// ---------------------------------------------------------------------------
// Asking the human: a macOS dialog the agent cannot click (its app is never approved, and every
// call is refused while the dialog is open).
// ---------------------------------------------------------------------------

export type HumanAnswer = "allow" | "deny" | "timeout"

/** Shows a dialog with osascript; message passed as an argument, never spliced into the script. */
export async function askHuman(
  message: string,
  buttons: { yes: string; no: string },
  timeoutSec = 120,
): Promise<HumanAnswer> {
  const { execFile } = await import("node:child_process")
  const command = process.env.SUPERVISED_COMPUTER_USE_CONFIRM ?? "/usr/bin/osascript"
  const script = [
    "on run argv",
    "activate",
    `set answer to display dialog (item 1 of argv) with title "Supervised Computer Use" buttons {(item 2 of argv), (item 3 of argv)} default button (item 2 of argv) cancel button (item 2 of argv) giving up after ${timeoutSec} with icon caution`,
    "if gave up of answer then return \"timeout\"",
    "return button returned of answer",
    "end run",
  ]
  const args = [...script.flatMap((line) => ["-e", line]), message, buttons.no, buttons.yes]
  return await new Promise<HumanAnswer>((resolve) => {
    execFile(command, args, { timeout: (timeoutSec + 10) * 1000 }, (error, stdout) => {
      const out = String(stdout ?? "").trim()
      if (error) return resolve("deny")
      if (out === "timeout") return resolve("timeout")
      resolve(out === buttons.yes ? "allow" : "deny")
    })
  })
}
