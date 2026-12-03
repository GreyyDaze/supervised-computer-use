import fs from "node:fs"
import path from "node:path"
import { itemStem, maskSecrets, matchesItemName } from "../core/shield.ts"
import { POLICY_DATA_DIR } from "./paths.ts"

/** The user's current request per session, in their own words. It decides what text the model
 *  may read (src/core/shield.ts taskScope). Written by the agent adapter from the user's message
 *  or from the approval the user confirms; never by the model's own tools. */
const TASK_FILE = path.join(POLICY_DATA_DIR, "tasks.json")

/** `at` changes when the user starts something new: a new message, a new approval with a task,
 *  or a reset command. A new `at` means a new step and time budget (src/core/index.ts). */
interface TaskRecord {
  task: string
  at: string
  turn?: string
  targets?: string[]
  clarifiedTargets?: string[]
  awaitingItem?: boolean
  released?: boolean
  approvalBlocked?: boolean
  computerUse?: boolean
}

type Tasks = Record<string, TaskRecord>

function load(): Tasks {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(TASK_FILE, "utf8"))
    return parsed && typeof parsed === "object" ? (parsed as Tasks) : {}
  } catch {
    return {}
  }
}

function save(tasks: Tasks): void {
  fs.mkdirSync(POLICY_DATA_DIR, { recursive: true })
  fs.writeFileSync(TASK_FILE, JSON.stringify(tasks, null, 2), "utf8")
}

/** Record the user's request. `turn` names the user's message (its id); a new message with the
 *  same words is still a new turn. Without `turn`, every call is the user's own new action. */
export function setTask(sessionID: string, task: string, turn?: string, targets?: string[], options: { computerUse?: boolean } = {}): void {
  const clean = maskSecrets(task.trim()).slice(-400)
  if (!sessionID || !clean) return
  const tasks = load()
  const current = tasks[sessionID]
  // The context hook runs on every model call, including after a clarification.
  if (turn !== undefined && current?.turn === turn) return
  const cleanTargets = cleanNames(targets ?? [])
  // Keep the file small: the latest 20 sessions.
  const entries = Object.entries(tasks).filter(([id]) => id !== sessionID).slice(-19)
  const record: (typeof tasks)[string] = {
    task: clean,
    at: stamp(current?.at),
    ...(turn ? { turn } : {}),
    ...(cleanTargets.length ? { targets: cleanTargets } : {}),
    ...(options.computerUse ? { computerUse: true } : {}),
  }
  save(Object.fromEntries([...entries, [sessionID, record]]))
}

/** A bare continuation keeps the user's task and its budget; only the turn changes. */
export function continueTask(sessionID: string, turn: string): boolean {
  const tasks = load()
  const current = tasks[sessionID]
  if (!current?.task) return false
  const { awaitingItem: _answered, approvalBlocked: _blocked, ...rest } = current
  save({ ...tasks, [sessionID]: { ...rest, turn, released: false } })
  return true
}

/** Set the named items without touching the task or its budget. */
export function setTargets(sessionID: string, targets: string[]): void {
  if (!sessionID) return
  const cleanTargets = cleanNames(targets)
  const tasks = load()
  const current = tasks[sessionID]
  if (!current || JSON.stringify(current.targets ?? []) === JSON.stringify(cleanTargets)) return
  save({ ...tasks, [sessionID]: { ...current, targets: cleanTargets } })
}

function cleanNames(values: string[]): string[] {
  const names = values.map((value) => maskSecrets(value.normalize("NFC").trim()).toLowerCase())
  return [...new Set(names.filter((value) => value.length > 0 && value.length <= 120))].slice(0, 10)
}

export function taskStateFor(sessionID: string | undefined): TaskRecord | undefined {
  return sessionID ? load()[sessionID] : undefined
}

/** Only a refusal that leaves the source unclear asks for a user reply. */
export function expectItemClarification(sessionID: string | undefined, taskAt: string | undefined): void {
  if (!sessionID) return
  const tasks = load()
  const current = tasks[sessionID]
  if (!current?.task || current.at !== taskAt || current.awaitingItem || current.released) return
  save({ ...tasks, [sessionID]: { ...current, awaitingItem: true } })
}

/** A trusted user reply narrows the current task without replacing its instruction or budget. */
export function clarifyTaskItem(sessionID: string, task: TaskRecord, turn: string, name: string): boolean {
  const tasks = load()
  const current = tasks[sessionID]
  const [target] = cleanNames([name])
  if (!current?.task || current.at !== task.at || current.turn !== task.turn || current.turn === turn || !target) return false
  const previous = current.clarifiedTargets ?? []
  const specific = previous.find((old) => matchesItemName(old, target)) ?? target
  save({ ...tasks, [sessionID]: {
    ...current,
    turn,
    clarifiedTargets: cleanNames([specific, ...previous.filter((old) => itemStem(old) !== itemStem(specific))]),
    awaitingItem: false,
    released: false,
    approvalBlocked: undefined,
  } })
  return true
}

/** A release prevents the same user turn from retaking the screen. */
export function markTaskReleased(sessionID: string, options: { approvalBlocked?: boolean } = {}): void {
  if (!sessionID) return
  const tasks = load()
  const current = tasks[sessionID]
  if (current?.released) return
  // A task can end by asking for a name; its next user message can still answer it.
  save({ ...tasks, [sessionID]: {
    ...(current ?? { task: "", at: stamp() }),
    released: true,
    ...(options.approvalBlocked ? { approvalBlocked: true } : {}),
  } })
}

/** The user asked for a new budget, keeping the task. No session id: every session. */
export function startNewBudget(sessionID?: string): number {
  const tasks = load()
  const ids = Object.keys(tasks).filter((id) => !sessionID || id === sessionID)
  for (const id of ids) tasks[id] = { ...tasks[id], at: stamp(tasks[id].at) }
  if (sessionID && !tasks[sessionID]) {
    tasks[sessionID] = { task: "", at: stamp() }
    ids.push(sessionID)
  }
  if (ids.length) save(tasks)
  return ids.length
}

/** When the current task (and its budget) began. */
export function taskStartedAt(sessionID: string | undefined): string | undefined {
  return taskStateFor(sessionID)?.at
}

/** A time stamp that always differs from the previous one, even within the same millisecond. */
function stamp(previous?: string): string {
  const now = new Date().toISOString()
  return now === previous ? `${now}+1` : now
}

export function taskFor(sessionID: string | undefined): string | undefined {
  return taskStateFor(sessionID)?.task || undefined
}
