import fs from "node:fs"
import path from "node:path"
import { maskSecrets } from "../core/shield.ts"
import { POLICY_DATA_DIR } from "./paths.ts"

/** The user's current request per session, in their own words. It decides what text the model
 *  may read (src/core/shield.ts taskScope). Written by the agent adapter from the user's message
 *  or from the approval the user confirms; never by the model's own tools. */
const TASK_FILE = path.join(POLICY_DATA_DIR, "tasks.json")

/** `at` changes when the user starts something new: a new message, a new approval with a task,
 *  or a reset command. A new `at` means a new step and time budget (src/core/index.ts). */
type Tasks = Record<string, { task: string; at: string; turn?: string }>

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
export function setTask(sessionID: string, task: string, turn?: string): void {
  const clean = maskSecrets(task.trim()).slice(-400)
  if (!sessionID || !clean) return
  const tasks = load()
  const current = tasks[sessionID]
  if (turn !== undefined && current?.task === clean && current.turn === turn) return
  // Keep the file small: the latest 20 sessions.
  const entries = Object.entries(tasks).filter(([id]) => id !== sessionID).slice(-19)
  save(Object.fromEntries([...entries, [sessionID, { task: clean, at: stamp(current?.at), ...(turn ? { turn } : {}) }]]))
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
  return sessionID ? load()[sessionID]?.at : undefined
}

/** A time stamp that always differs from the previous one, even within the same millisecond. */
function stamp(previous?: string): string {
  const now = new Date().toISOString()
  return now === previous ? `${now}+1` : now
}

export function taskFor(sessionID: string | undefined): string | undefined {
  return sessionID ? load()[sessionID]?.task || undefined : undefined
}
