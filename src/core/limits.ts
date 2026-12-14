export interface Step {
  method: string
  params?: Record<string, unknown>
  waitBefore?: number
  waitAfter?: number
}

export interface RetryPolicy {
  count: number
  on: string[]
  refresh?: boolean
}

export class StepBudget {
  readonly maxSteps: number
  readonly timeoutMs: number
  private steps = 0
  private readonly started = Date.now()

  constructor(maxSteps: number, timeoutMs: number) {
    this.maxSteps = maxSteps
    this.timeoutMs = timeoutMs
  }

  check(): void {
    this.steps += 1
    if (this.steps > this.maxSteps) {
      throw new Error(`Step budget exceeded (${this.maxSteps}). Stop and report progress.`)
    }
    const elapsed = Date.now() - this.started
    if (elapsed > this.timeoutMs) {
      throw new Error(`Time budget exceeded (${Math.round(this.timeoutMs / 1000)}s).`)
    }
  }

  get used(): number {
    return this.steps
  }
}

/** Only the user starts a new budget: a new message to the agent, or a reset command. */
export const NEW_BUDGET_HINT =
  "Stop and tell the user what is done and what is left. Only the user can start a new budget: by sending a new message, with /supervised-computer-use reset (OpenCode), or `supervised-computer-use reset` in a terminal."

/** Budget for one task: steps, and the time the computer tools themselves run.
 *  The model's thinking and its non-computer work (file search, reading) are not counted. */
export class SessionBudget {
  maxSteps: number
  timeoutMs: number
  private steps = 0
  private usedMs = 0

  constructor(maxSteps: number, timeoutMs: number) {
    this.maxSteps = maxSteps
    this.timeoutMs = timeoutMs
  }

  /** Infinity means the user turned the budget off. */
  get unlimited(): boolean {
    return !Number.isFinite(this.maxSteps) || !Number.isFinite(this.timeoutMs)
  }

  /** The user's budget command takes effect at the next budget boundary. */
  configure(maxSteps: number, timeoutMs: number): void {
    this.maxSteps = maxSteps
    this.timeoutMs = timeoutMs
  }

  check(extra = 1): void {
    if (this.unlimited) {
      this.steps += extra
      return
    }
    if (this.steps + extra > this.maxSteps) {
      throw new Error(`Session step budget exhausted (${this.maxSteps} steps). ${NEW_BUDGET_HINT}`)
    }
    if (this.usedMs > this.timeoutMs) {
      throw new Error(
        `Session time budget exhausted (${Math.round(this.timeoutMs / 1000)}s of computer time). ${NEW_BUDGET_HINT}`,
      )
    }
    this.steps += extra
  }

  /** Time a computer tool ran, minus any time spent waiting for the user's answer. */
  addTime(ms: number): void {
    if (ms > 0) this.usedMs += ms
  }

  get used(): number {
    return this.steps
  }

  get remaining(): { steps: number | null; seconds: number | null } {
    if (this.unlimited) return { steps: null, seconds: null }
    return {
      steps: Math.max(0, this.maxSteps - this.steps),
      seconds: Math.max(0, Math.round((this.timeoutMs - this.usedMs) / 1000)),
    }
  }

  reset(): void {
    this.steps = 0
    this.usedMs = 0
  }
}

/** Detects the classic agent failure loop: the same action failing repeatedly. */
export class Watchdog {
  private history: Array<{ signature: string; ok: boolean }> = []

  record(signature: string, ok: boolean): void {
    this.history.push({ signature, ok })
    if (this.history.length > 12) this.history.shift()
  }

  /** The last three actions were the same action on the same target, and all failed. */
  get stuck(): boolean {
    const tail = this.history.slice(-3)
    return tail.length === 3 && tail.every((entry) => entry.signature === tail[0].signature && !entry.ok)
  }

  /** Only that repeated action is blocked: a different target or a different way still runs. */
  blocks(signature: string): boolean {
    return this.stuck && this.history.at(-1)?.signature === signature
  }

  reset(): void {
    this.history = []
  }
}

/** Helper methods a `computer_batch` step may call. `wait` is the only non-native one. */
export const BATCH_METHODS = new Set([
  "wait",
  "permissions",
  "list_apps",
  "focused_element",
  "frontmost_app",
  "list_displays",
  "list_windows",
  "capture_window",
  "launch_app",
  "activate_app",
  "element_frame",
  "click_ref",
  "get_app_state",
  "ax_action",
  "capture_display",
  "zoom",
  "ocr",
  "find_text",
  "element_at_point",
  "grid",
  "clipboard_read",
  "clipboard_write",
  "click",
  "drag",
  "type_text",
  "press_key",
  "scroll",
  "scroll_to_visible",
  "focus_element",
  "cursor_position",
  "prune_frames",
  "record_start",
  "record_stop",
  "record_status",
  "record_render",
])

export function validateSteps(input: unknown): Step[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error("`steps` must be a non-empty array.")
  }
  return input.map((value, index) => {
    if (!value || typeof value !== "object") {
      throw new Error(`Step ${index} must be an object.`)
    }
    const step = value as Partial<Step>
    if (typeof step.method !== "string" || !BATCH_METHODS.has(step.method)) {
      throw new Error(`Step ${index} has unsupported method ${String(step.method)}.`)
    }
    return {
      method: step.method,
      params: step.params ?? {},
      waitBefore: step.waitBefore,
      waitAfter: step.waitAfter,
    }
  })
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(0, ms), 30_000)))
