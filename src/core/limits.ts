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

/** Cross-call budget: prevents a slow burn across many small tool calls. */
export class SessionBudget {
  readonly maxSteps: number
  readonly timeoutMs: number
  private steps = 0
  /** Starts at the first action, not when the server starts (setup can take minutes). */
  private started: number | undefined

  constructor(maxSteps: number, timeoutMs: number) {
    this.maxSteps = maxSteps
    this.timeoutMs = timeoutMs
  }

  check(extra = 1): void {
    if (this.steps + extra > this.maxSteps) {
      throw new Error(`Session step budget exhausted (${this.maxSteps}). Call computer_reset or stop.`)
    }
    this.started ??= Date.now()
    if (Date.now() - this.started > this.timeoutMs) {
      throw new Error(
        `Session time budget exhausted (${Math.round(this.timeoutMs / 1000)}s). Stop and tell the user what is blocking you; computer_reset starts a new budget only if the user wants you to keep going.`,
      )
    }
    this.steps += extra
  }

  get used(): number {
    return this.steps
  }

  reset(): void {
    this.steps = 0
    this.started = undefined
  }
}

/** Detects the classic agent failure loop: the same action failing repeatedly. */
export class Watchdog {
  private history: Array<{ signature: string; ok: boolean }> = []

  record(signature: string, ok: boolean): void {
    this.history.push({ signature, ok })
    if (this.history.length > 12) this.history.shift()
  }

  get stuck(): boolean {
    const tail = this.history.slice(-3)
    return tail.length === 3 && tail.every((entry) => entry.signature === tail[0].signature && !entry.ok)
  }

  reset(): void {
    this.history = []
  }
}

const ALLOWED = new Set([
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
    if (typeof step.method !== "string" || !ALLOWED.has(step.method)) {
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
