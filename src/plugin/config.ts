import fs from "node:fs"
import path from "node:path"
import { POLICY_DATA_DIR } from "../policy/paths.ts"
import { runnable } from "../paths.ts"

export type Profile = "ax" | "visual"

export interface Options {
  /** Upstream MCP server stays disconnected when false. */
  enabled: boolean
  /** Executable that provides our from-scratch MCP server. */
  command: string
  args: string[]
  profile: Profile
  maxSteps: number
  timeoutMs: number
  env: Record<string, string>
}

export const OPENCODE_COMMAND = "supervised-computer-use"

/** MCP server name. Normalized tool prefix is `computer_core_*`. */
export const SERVER_NAME = "computer_core"
export const TOOL_PREFIX = `${SERVER_NAME}_*`
export const APP_ACCESS_ACTION = "computer_use"
/** Separate namespace so plugin tools never collide with core tools. */
export const NAMESPACE = "computer_ctl"

const serverEntry = runnable("core/index")

export const DATA_DIR = POLICY_DATA_DIR

/**
 * Program that runs the server's TypeScript entry. Never the host app's own binary:
 * inside OpenCode 2.4+ `process.execPath` is the `opencode` executable, which would
 * treat `index.ts` as a subcommand, print its help to stdout and exit.
 */
export function resolveRuntime(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
): string {
  if (env.SUPERVISED_COMPUTER_USE_SERVER_BIN) return env.SUPERVISED_COMPUTER_USE_SERVER_BIN
  if (/^(node|bun)(\.exe)?$/i.test(path.basename(execPath))) return execPath
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, "node")
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {}
  }
  return "node"
}

const DEFAULTS: Options = {
  enabled: false,
  command: resolveRuntime(),
  args: [serverEntry],
  profile: "ax",
  maxSteps: 40,
  timeoutMs: 300_000,
  env: {},
}

function str(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback
}

function num(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback
}

export function resolveOptions(raw: unknown): Options {
  const options = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const env =
    options.env && typeof options.env === "object"
      ? Object.fromEntries(
          Object.entries(options.env as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : {}

  return {
    // Automation (the eval harness) can start enabled; a person's session starts off.
    enabled: options.enabled === true || process.env.SUPERVISED_COMPUTER_USE_ENABLED === "1",
    command: str(options.command, DEFAULTS.command),
    args: Array.isArray(options.args)
      ? options.args.filter((value): value is string => typeof value === "string")
      : [...DEFAULTS.args],
    profile: options.profile === "visual" ? "visual" : "ax",
    maxSteps: num(options.maxSteps, DEFAULTS.maxSteps),
    timeoutMs: num(options.timeoutMs, DEFAULTS.timeoutMs),
    env,
  }
}

export function mcpServerConfig(options: Options) {
  return {
    type: "local" as const,
    command: [options.command, ...options.args],
    environment: options.env,
    codemode: true,
    disabled: !options.enabled,
  }
}

/** Rules installed on a session after approval / restored on release. */
export function gateRules(allowed: boolean) {
  return [
    {
      action: TOOL_PREFIX,
      resource: "*",
      effect: allowed ? ("allow" as const) : ("deny" as const),
    },
  ]
}
