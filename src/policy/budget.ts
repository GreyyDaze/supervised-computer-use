import fs from "node:fs"
import path from "node:path"
import { POLICY_DATA_DIR } from "./paths.ts"

/** Step and computer-time limits for one task. Only the user may change them. */
export interface Budget {
  steps: number
  seconds: number
}

export const BUDGET_LIMITS = { maxSteps: 200, minSteps: 1, maxSeconds: 1800, minSeconds: 30 }

const FILE = path.join(POLICY_DATA_DIR, "budget.json")

interface Stored {
  global?: Budget | null
  tasks?: Record<string, Budget | null>
}

/** No budget unless the host explicitly sets one; a user command can turn it on or off. */
function defaults(): Budget | null {
  const steps = process.env.COMPUTER_USE_MAX_STEPS
  const time = process.env.COMPUTER_USE_TIMEOUT_MS
  if (!steps && !time) return null
  return {
    steps: Number(steps ?? 40),
    seconds: Number(time ?? 300_000) / 1000,
  }
}

function load(): Stored {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(FILE, "utf8"))
    return parsed && typeof parsed === "object" ? (parsed as Stored) : {}
  } catch {
    return {}
  }
}

function save(value: Stored): void {
  fs.mkdirSync(POLICY_DATA_DIR, { recursive: true })
  fs.writeFileSync(FILE, JSON.stringify(value, null, 2), "utf8")
}

function clean(budget: Budget | null): Budget | null {
  if (!budget) return null
  return {
    steps: Math.min(BUDGET_LIMITS.maxSteps, Math.max(BUDGET_LIMITS.minSteps, Math.round(budget.steps))),
    seconds: Math.min(BUDGET_LIMITS.maxSeconds, Math.max(BUDGET_LIMITS.minSeconds, Math.round(budget.seconds))),
  }
}

/** Global default with an optional override for one session's current task. Null means no budget. */
export function budgetFor(sessionID?: string): Budget | null {
  const stored = load()
  if (sessionID && stored.tasks && Object.hasOwn(stored.tasks, sessionID)) return clean(stored.tasks[sessionID] ?? null)
  if (Object.hasOwn(stored, "global")) return clean(stored.global ?? null)
  return defaults()
}

export function setBudget(
  scope: "global" | "task",
  sessionID: string | undefined,
  steps?: number,
  seconds?: number,
  off = false,
): Budget | null {
  const stored = load()
  if (scope === "global") {
    const current = stored.global ?? defaults() ?? { steps: 40, seconds: 300 }
    const next = off ? null : clean({ steps: steps ?? current.steps, seconds: seconds ?? current.seconds })
    save({ ...stored, global: next })
    return next
  }
  if (!sessionID) throw new Error("A task budget needs a session.")
  const current = stored.tasks?.[sessionID] ?? budgetFor(sessionID) ?? { steps: 40, seconds: 300 }
  const next = off ? null : clean({ steps: steps ?? current.steps, seconds: seconds ?? current.seconds })
  save({ ...stored, tasks: { ...(stored.tasks ?? {}), [sessionID]: next } })
  return next
}

export function clearTaskBudget(sessionID: string): void {
  const stored = load()
  if (!stored.tasks || !Object.hasOwn(stored.tasks, sessionID)) return
  const tasks = { ...stored.tasks }
  delete tasks[sessionID]
  save({ ...stored, tasks })
}

function numberField(value: string, name: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number.`)
  return Number(value)
}

function secondsField(value: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(s|sec|m|min|mins|minutes?)?$/i.exec(value.trim())
  if (!match) throw new Error('Time must be seconds or minutes, e.g. 90s or 5m.')
  const amount = Number(match[1])
  const unit = (match[2] ?? "s").toLowerCase()
  const seconds = unit.startsWith("m") ? amount * 60 : amount
  if (!Number.isFinite(seconds)) throw new Error('Time must be seconds or minutes, e.g. 90s or 5m.')
  return seconds
}

function budgetText(budget: Budget | null): string {
  return budget ? `${budget.steps} steps / ${Math.round(budget.seconds)}s of computer time` : "no step or time budget"
}

/** Parse show, set, clear, and `none` forms of the user's budget command. */
export function parseBudgetArgs(args: string[]): {
  scope: "global" | "task" | "clear"
  steps?: number
  seconds?: number
  off?: boolean
} {
  const words = args.map((value) => value.trim()).filter(Boolean)
  const first = words[0]?.toLowerCase()
  const scope = first === "task" || first === "global" || first === "clear" ? (words.shift() as "task" | "global" | "clear") : "global"
  if (scope === "clear") {
    if (words.length) throw new Error("Use: budget clear")
    return { scope }
  }
  const [steps, seconds, extra] = words
  if (!steps) throw new Error("Use: budget [task|global] <steps> <time> | none, e.g. budget task 80 10m")
  if (/^(none|off|unlimited|no)$/i.test(steps)) {
    if (seconds || extra) throw new Error('Use: budget [task|global] none')
    return { scope, off: true }
  }
  if (!seconds || extra) throw new Error("Use: budget [task|global] <steps> <time> | none, e.g. budget task 80 10m")
  return { scope, steps: numberField(steps, "Steps"), seconds: secondsField(seconds) }
}

export function describeBudget(sessionID?: string): string {
  const stored = load()
  const global = Object.hasOwn(stored, "global") ? stored.global ?? null : defaults()
  return [
    `Global default: ${budgetText(global)}.`,
    sessionID ? `This task: ${budgetText(budgetFor(sessionID))}.` : "",
    `Limits when set: ${BUDGET_LIMITS.minSteps}-${BUDGET_LIMITS.maxSteps} steps, ${BUDGET_LIMITS.minSeconds}-${BUDGET_LIMITS.maxSeconds}s.`,
  ].filter(Boolean).join("\n")
}
