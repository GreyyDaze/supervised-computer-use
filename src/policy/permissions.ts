import fs from "node:fs"
import { GRANTS_FILE, POLICY_DATA_DIR } from "./paths.ts"

export type ControlLevel = "view" | "click" | "full"

export interface Grant {
  app: string
  level: ControlLevel
  extras: string[]
  grantedAt: string
  sessionID: string
  /** How the human approved it, e.g. "opencode_permission_prompt", "terminal_prompt", "cli". */
  approvedVia?: string
}

/** Web browsers. Computer use never drives them: they are view-only, and web
 *  tasks are handed to a browser MCP (e.g. Playwright MCP) instead. */
const BROWSERS = /safari|chrome|chromium|firefox|\bedge\b|browser|brave|\barc\b|opera|vivaldi/i

export function isBrowserApp(name: string): boolean {
  return BROWSERS.test(name)
}

export const BROWSER_HANDOFF_HINT =
  "View-only. For web pages, use a browser MCP such as Playwright MCP (call computer_handoff_browser)"

const SENTINELS: Array<{ test: RegExp; message: string }> = [
  { test: BROWSERS, message: BROWSER_HANDOFF_HINT },
  { test: /terminal|iterm|warp|vs\s?code|cursor/i, message: "Can run commands on your computer" },
  { test: /^finder$/i, message: "Can open, change, or delete any file, and run apps and scripts" },
  { test: /system settings|system preferences/i, message: "Can change system settings" },
]
/** Never approve these, regardless of user request. Mirrors the upstream
 *  password-manager refusal, but enforced in the shared policy module so
 *  every agent adapter inherits it. */
const PASSWORD_MANAGERS: Array<{ test: RegExp; reason: string }> = [
  {
    test: /1password|bitwarden|keepass|keepassxc|lastpass|dashlane|enpass|roboform|keeper|keeweb|password manager|keychain access|icloud keychain|credential manager/i,
    reason: "Password manager — computer use must never read or operate it",
  },
]

export function deniedAppReason(name: string): string | undefined {
  return PASSWORD_MANAGERS.find((entry) => entry.test.test(name))?.reason
}

export function refusedApps(apps: string[]): Array<{ app: string; reason: string }> {
  return apps.flatMap((app) => {
    const reason = deniedAppReason(app)
    return reason ? [{ app, reason }] : []
  })
}

const VIEW_ONLY = /safari|chrome|firefox|edge|browser|brave|trading|broker/i
const CLICK_ONLY = /terminal|iterm|warp|vs\s?code|cursor|xcode/i

export function classifyApp(name: string): { level: ControlLevel; sentinel?: string } {
  const level: ControlLevel = VIEW_ONLY.test(name)
    ? "view"
    : CLICK_ONLY.test(name)
      ? "click"
      : "full"
  const sentinel = SENTINELS.find((entry) => entry.test.test(name))?.message
  return sentinel ? { level, sentinel } : { level }
}

export function checkApps(
  requested: string[],
  grants: Grant[],
  sessionID: string,
): { missing: string[]; warnings: string[]; refused: Array<{ app: string; reason: string }> } {
  const mine = grants.filter((grant) => grant.sessionID === sessionID)
  const missing = requested.filter(
    (app) => !mine.some((grant) => grant.app.toLowerCase() === app.toLowerCase()),
  )
  const warnings = requested.flatMap((app) => {
    const { sentinel } = classifyApp(app)
    return sentinel ? [`${app}: ${sentinel}`] : []
  })
  return { missing, warnings, refused: refusedApps(requested) }
}

export function makeGrants(
  apps: string[],
  extras: string[],
  sessionID: string,
  now = new Date().toISOString(),
  approvedVia?: string,
): Grant[] {
  return apps.map((app) => ({
    app,
    level: classifyApp(app).level,
    extras: [...extras],
    grantedAt: now,
    sessionID,
    ...(approvedVia ? { approvedVia } : {}),
  }))
}

export function grantsForSession(grants: Grant[], sessionID: string): Grant[] {
  return grants.filter((grant) => grant.sessionID === sessionID)
}

export function withoutSession(grants: Grant[], sessionID: string): Grant[] {
  return grants.filter((grant) => grant.sessionID !== sessionID)
}

export function loadGrants(): Grant[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(GRANTS_FILE, "utf8"))
    return Array.isArray(parsed) ? (parsed as Grant[]) : []
  } catch {
    return []
  }
}

export function saveGrants(grants: Grant[]): void {
  fs.mkdirSync(POLICY_DATA_DIR, { recursive: true })
  fs.writeFileSync(GRANTS_FILE, JSON.stringify(grants, null, 2), "utf8")
}

export function addGrants(grants: Grant[]): void {
  const existing = loadGrants()
  const fresh = grants.filter(
    (grant) =>
      !existing.some(
        (item) =>
          item.sessionID === grant.sessionID &&
          item.app.toLowerCase() === grant.app.toLowerCase(),
      ),
  )
  saveGrants([...existing, ...fresh])
}
