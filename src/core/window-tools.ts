/**
 * Window tools: list windows, manage one window, move/resize, tile.
 *
 * A window is always bound to a random token when it is listed, so an action
 * cannot hit a different window that reused an ID.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import type { NativeBridge } from "./bridge.ts"
import type { SessionBudget } from "./limits.ts"
import { appMatches, decide, isSystemSettings, loadPolicy, type AppInfo, type Policy } from "./security.ts"
import { maskSecrets } from "./shield.ts"
import { shieldWindowTitle } from "./shield.ts"
import type { ErrorResult, ExpectedItem, TextResult } from "./context.ts"

type RunningApp = AppInfo & { pid: number }

export type WindowResult = {
  outcome: "applied" | "unchanged" | "adjusted" | "closed" | "needs_user" | "not_applied" | "dry_run"
  window: { windowId: number; pid: number; focused?: boolean; state?: string } | null
  message?: string
  windowId: number
  budgetLeft: { steps: number | null; seconds: number | null }
}

export const windowIdSchema = z.number().int().positive().max(0xffffffff).describe("ID of the exact window from computer_list_windows.")
export type WindowTarget = { pid: number; app: AppInfo; token?: string; focusedInApp?: boolean; title?: string; oneWindowClose?: boolean }

export interface WindowToolDeps {
  server: McpServer
  bridge: NativeBridge
  budget: SessionBudget
  guardedCallOnce<T>(method: string, params?: Record<string, unknown>, expected?: ExpectedItem, signal?: AbortSignal): Promise<T>
  text(value: unknown): TextResult
  failure(error: unknown): ErrorResult
  clearWorkingState(pid?: number): void
  taskOpenedWindows: Map<number, { pid: number; title: string; closed?: boolean }>
}

export interface WindowTools {
  resolveWindowTarget(windowId: unknown, policy: Policy, close?: boolean): Promise<WindowTarget>
  applyWindow(method: string, params: { windowId: number } & Record<string, unknown>, signal: AbortSignal): Promise<WindowResult>
  runWindowTool(method: string, params: { windowId: number } & Record<string, unknown>, signal: AbortSignal): Promise<TextResult | ErrorResult>
  oneWindowCloseGrant(app: AppInfo): { app: string; level: "click" }
  register(): void
}

export function createWindowTools(deps: WindowToolDeps): WindowTools {
  const { server, bridge, budget, guardedCallOnce, text, failure, clearWorkingState, taskOpenedWindows } = deps

  function approvedWindowPids(apps: RunningApp[], policy: Policy): number[] {
    if (policy.taskReleased) return []
    return apps.filter((app) => policy.grants.some((grant) => appMatches(grant.app, app))).map(({ pid }) => pid)
  }

  function oneWindowCloseGrant(app: AppInfo) {
    return { app: app.bundleId || app.name, level: "click" as const }
  }

  function canRequestWindowClose(app: AppInfo): boolean {
    return !isSystemSettings(app) && decide("window_action", { action: "close" }, [app], { grants: [oneWindowCloseGrant(app)] }).ok
  }

  async function resolveWindowTarget(windowId: unknown, policy: Policy, close = false): Promise<WindowTarget> {
    const { apps } = await bridge.call<{ apps: RunningApp[] }>("list_apps")
    type Binding = { pid: number; windowToken?: string; focusedInApp?: boolean; title?: string }
    const approvedPids = approvedWindowPids(apps, policy)
    let bound = await bridge.call<Binding>("window_target", { windowId, approvedPids })
    const app = apps.find((app) => app.pid === bound.pid)
    if (!app) throw new Error("The window's app is not running or could not be verified. Use computer_list_windows again.")
    const oneWindowClose = close && !approvedPids.includes(app.pid) && canRequestWindowClose(app)
    if (oneWindowClose) {
      bound = await bridge.call<Binding>("window_target", { windowId, approvedPids, closeOnlyPid: app.pid })
      if (bound.pid !== app.pid) throw new Error("The window's owner changed. Use computer_list_windows again.")
    }
    return { pid: app.pid, app, token: bound.windowToken, focusedInApp: bound.focusedInApp,
      title: shieldWindowTitle(bound.title)?.replace(/\s+/g, " "), oneWindowClose }
  }

  const windowStateSchema = z.object({
    windowId: z.number().int().describe("Current window ID."),
    pid: z.number().int().describe("Owning process ID."),
    state: z.enum(["normal", "minimized", "maximized", "full_screen", "unknown"]).default("unknown"),
    focused: z.boolean().optional().describe("Whether this is the focused window of the foreground app, when known."),
    displayId: z.number().int().nullable().default(null).describe("Display containing most of the window, or null if unknown or off-screen."),
    x: z.number().optional(), y: z.number().optional(),
    width: z.number().optional(), height: z.number().optional(),
  })
  const windowEntrySchema = windowStateSchema.extend({ owner: z.string(), title: z.string() })
  const windowListSchema = z.object({ windows: z.array(windowEntrySchema.extend({
    actionable: z.boolean().describe("Whether the window has matched controls and app-level access. The live safety gate still checks each action."),
    closeAccess: z.enum(["available", "confirmation_required", "unavailable"])
      .describe("confirmation_required means this exact window can be requested without approving the app."),
  })) })
  const nativeWindowListSchema = z.object({ windows: z.array(windowEntrySchema.extend({ accessible: z.boolean().optional(), canClose: z.boolean().optional() })) })
  const windowOutcomeSchema = z.object({
    outcome: z.enum(["applied", "unchanged", "adjusted", "closed", "needs_user", "not_applied", "dry_run"])
      .describe("adjusted: the app applied different bounds; needs_user: wait for the user; not_applied: the requested change could not be verified."),
    window: windowStateSchema.nullable().describe("Observed state; null for a closed window or a dry run."),
    message: z.string().optional(),
  })
  const windowResultSchema = windowOutcomeSchema.extend({
    windowId: windowIdSchema,
    budgetLeft: z.object({ steps: z.number().int().nullable(), seconds: z.number().int().nullable() }),
  })

  async function applyWindow(method: string, params: { windowId: number } & Record<string, unknown>, signal: AbortSignal) {
    const output = await guardedCallOnce<z.input<typeof windowOutcomeSchema> | { dryRun: true }>(method, params, undefined, signal)
    const result = windowResultSchema.parse({
      ...("dryRun" in output ? { outcome: "dry_run", window: null, message: "Dry run: no window changes were made." } : output),
      windowId: params.windowId,
      budgetLeft: budget.remaining,
    })
    if (result.message) result.message = maskSecrets(result.message)
    if (params.action === "focus" && result.outcome !== "dry_run") {
      if (result.window?.focused && result.window.windowId === params.windowId) clearWorkingState(result.window.pid)
      else if (result.outcome !== "not_applied") {
        result.outcome = "not_applied"
        result.message = "The requested window was not verified in front."
      }
    }
    if (result.outcome === "closed") {
      const tracked = taskOpenedWindows.get(params.windowId)
      if (tracked) tracked.closed = true
    }
    return result
  }

  async function runWindowTool(method: string, params: { windowId: number } & Record<string, unknown>, signal: AbortSignal) {
    try {
      const result = await applyWindow(method, params, signal)
      return { ...text(result), structuredContent: result, ...(result.outcome === "not_applied" ? { isError: true } : {}) }
    } catch (error) {
      return failure(error)
    }
  }

  function register(): void {
    server.registerTool(
      "computer_list_windows",
      {
        title: "List desktop windows",
        description: "List desktop windows, including minimized or full-screen windows of approved macOS apps. Check actionable and closeAccess before choosing a window ID.",
        inputSchema: z.strictObject({ pid: z.number().int().positive().optional().describe("Only list windows of this process ID from computer_list_apps.") }),
        outputSchema: windowListSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ pid }) => {
        try {
          const policy = loadPolicy()
          const apps = process.platform === "darwin" && policy.grants.length && !policy.taskReleased
            ? (await bridge.call<{ apps: RunningApp[] }>("list_apps")).apps : []
          const approvedPids = approvedWindowPids(apps, policy)
          const closeOnlyPids = apps.filter((app) => !approvedPids.includes(app.pid) && canRequestWindowClose(app)).map(({ pid }) => pid)
          const params = process.platform === "darwin" ? { includeState: true, approvedPids, closeOnlyPids, pid } : {}
          const listed = nativeWindowListSchema.parse(await bridge.call("list_windows", params))
          const windows = listed.windows.filter((window) => pid === undefined || window.pid === pid).map(({ accessible, canClose, ...window }) => {
            const app = apps.find(({ pid }) => pid === window.pid)
            const canAct = (action: string) => !!app && accessible === true && decide("window_action", { action }, [app], policy).ok
            const approved = approvedPids.includes(window.pid)
            const closable = canClose === true && canAct("close")
            const canRequest = canClose === true && !approved && closeOnlyPids.includes(window.pid)
            return { ...window, title: shieldWindowTitle(window.title) ?? "", owner: maskSecrets(window.owner),
              actionable: closable || canAct("focus") || canAct("minimize"),
              closeAccess: closable ? "available" : canRequest ? "confirmation_required" : "unavailable" }
          })
          const data = windowListSchema.parse({ windows })
          return { ...text(data), structuredContent: data }
        } catch (error) {
          return failure(error)
        }
      },
    )

    if (process.platform !== "darwin") return
    server.registerTool("computer_window_action", {
      title: "Manage one window",
      description: "Manage a macOS window by ID. Use computer_focus to bring it forward. For an unapproved window marked confirmation_required, Close requests one-time approval to close just that window. needs_user means wait for the user to resolve the dialog.",
      inputSchema: z.strictObject({
        windowId: windowIdSchema,
        action: z.enum(["focus", "minimize", "restore", "maximize", "enter_full_screen", "exit_full_screen", "close"]),
      }),
      outputSchema: windowResultSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    }, (params, { signal }) => runWindowTool("window_action", params, signal))

    server.registerTool("computer_set_window_bounds", {
      title: "Move or resize a window",
      description: "Move or resize one approved macOS window by ID. Supply at least one of x, y, width, or height. Coordinates are global top-left points and may be negative. The tool tries to preserve omitted values and reports the actual bounds if the app limits the change.",
      inputSchema: z.strictObject({
        windowId: windowIdSchema,
        x: z.number().min(-1_000_000).max(1_000_000).optional().describe("Left edge in global points."),
        y: z.number().min(-1_000_000).max(1_000_000).optional().describe("Top edge in global points."),
        width: z.number().min(1).max(1_000_000).optional().describe("Outer width in points."),
        height: z.number().min(1).max(1_000_000).optional().describe("Outer height in points."),
      }).refine(({ x, y, width, height }) => [x, y, width, height].some((value) => value !== undefined), {
        message: "Specify at least one of x, y, width, or height.",
      }),
      outputSchema: windowResultSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, (params, { signal }) => runWindowTool("set_window_bounds", params, signal))

    server.registerTool("computer_place_window", {
      title: "Tile or place a window",
      description: "Put one approved macOS window in a half or corner of the usable display, or center it at its current size. Supply a displayId from computer_list_displays to place it on another monitor. Defaults to the window's display, or the main display if it is off-screen.",
      inputSchema: z.strictObject({
        windowId: windowIdSchema,
        placement: z.enum(["center", "left", "right", "top", "bottom", "top_left", "top_right", "bottom_left", "bottom_right"]),
        displayId: z.number().int().positive().max(0xffffffff).optional().describe("Target display ID from computer_list_displays."),
      }),
      outputSchema: windowResultSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, (params, { signal }) => runWindowTool("place_window", params, signal))
  }

  return { resolveWindowTarget, applyWindow, runWindowTool, oneWindowCloseGrant, register }
}
