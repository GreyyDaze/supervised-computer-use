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

/* The access table. Each pattern matches an app's display name AND its bundle id, so the level
 * holds whatever name the agent asked for ("Code", "com.microsoft.VSCode", "Visual Studio Code").
 *   Browsers, trading or broker apps            -> view only
 *   Terminals and code editors (incl. Xcode)    -> click only
 *   Finder, System Settings, all other apps     -> full (Finder and Settings with a warning)
 *   Password managers                           -> always refused */

/** Web browsers. Computer use never drives them: they are view-only, and web
 *  tasks are handed to a browser MCP (e.g. Playwright MCP) instead. */
const BROWSERS =
  /safari|chrome|chromium|firefox|\bedge\b|edgemac|microsoft edge|browser|brave|\barc\b|thebrowser|opera|vivaldi|orion|duckduckgo|librewolf|waterfox|sigmaos/i
/** Trading, broker and crypto exchange apps: view only, never operated. */
const TRADING =
  /trading|trader|broker|robinhood|webull|thinkorswim|e\*?trade|fidelity|schwab|interactive brokers|\bibkr\b|tradestation|metatrader|\bmt[45]\b|etoro|coinbase|binance|kraken|tastytrade|tastyworks|ninjatrader/i
/** Terminals and code editors: they run commands, so click only. */
const TERMINALS_AND_IDES =
  /terminal|iterm|\bwarp\b|dev\.warp|ghostty|alacritty|\bkitty\b|wezterm|\bhyper\b|tabby|vs\s?code|visual studio code|^code$|com\.microsoft\.vscode|cursor|todesktop\.230313mzl4w4u92|xcode|windsurf|\bzed\b|dev\.zed|jetbrains|intellij|pycharm|webstorm|goland|clion|\brider\b|phpstorm|rubymine|android studio|sublime text/i
const FINDER = /^finder$|^com\.apple\.finder$/i
const SETTINGS = /system settings|system preferences|com\.apple\.systempreferences|^com\.apple\.settings/i

export function isBrowserApp(name: string): boolean {
  return BROWSERS.test(name)
}

export const BROWSER_HANDOFF_HINT =
  "View-only. For web pages, use a browser MCP such as Playwright MCP (call computer_handoff_browser)"

const SENTINELS: Array<{ test: RegExp; message: string }> = [
  { test: BROWSERS, message: BROWSER_HANDOFF_HINT },
  { test: TRADING, message: "Trading or broker app: view-only, never operated" },
  { test: TERMINALS_AND_IDES, message: "Can run commands on your computer" },
  { test: FINDER, message: "Can open, change, or delete any file, and run apps and scripts" },
  { test: SETTINGS, message: "Can change system settings" },
]
/** Never approve these, regardless of user request. Mirrors the upstream
 *  password-manager refusal, but enforced in the shared policy module so
 *  every agent adapter inherits it. */
const PASSWORD_MANAGERS: Array<{ test: RegExp; reason: string }> = [
  {
    test: /1password|onepassword|agilebits|bitwarden|keepass|keepassxc|lastpass|dashlane|enpass|roboform|keeper|keeweb|nordpass|proton pass|password manager|keychain\s?access|com\.apple\.keychainaccess|icloud keychain|^passwords$|com\.apple\.passwords|credential manager/i,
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

const RANK: Record<ControlLevel, number> = { view: 0, click: 1, full: 2 }
/** The stricter of two levels. */
export function strictest(a: ControlLevel, b: ControlLevel): ControlLevel {
  return RANK[a] <= RANK[b] ? a : b
}

export function classifyApp(name: string): { level: ControlLevel; sentinel?: string } {
  const level: ControlLevel =
    BROWSERS.test(name) || TRADING.test(name) ? "view" : TERMINALS_AND_IDES.test(name) ? "click" : "full"
  const sentinel = SENTINELS.find((entry) => entry.test.test(name))?.message
  return sentinel ? { level, sentinel } : { level }
}

/** The level the table gives a running app, from its name and its bundle id (the stricter wins). */
export function levelForApp(app: { name: string; bundleId?: string }): ControlLevel {
  const byName = classifyApp(app.name).level
  return app.bundleId ? strictest(byName, classifyApp(app.bundleId).level) : byName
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
