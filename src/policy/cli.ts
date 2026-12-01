#!/usr/bin/env node
/**
 * Terminal approval fallback for agents whose MCP child has no prompt channel.
 * The user runs this in their own terminal; it writes to the same policy store.
 *
 *   node src/policy/cli.ts --session freebuff --apps TextEdit,Finder
 *   node src/policy/cli.ts --session freebuff --release
 *
 * The CLI exits right after approving, so its lock is held for a fixed time
 * (--minutes, default 30) instead of being tied to this process.
 */
import readline from "node:readline"
import {
  auditDecision,
  checkAccess,
  clearStaleSession,
  grantAccess,
  setTask,
  revokeSession,
} from "./index.ts"

function arg(name: string): string | undefined {
  const prefix = `--${name}`
  const direct = process.argv.find((value) => value.startsWith(`${prefix}=`))
  if (direct) return direct.slice(prefix.length + 1)
  const index = process.argv.indexOf(prefix)
  return index >= 0 ? process.argv[index + 1] : undefined
}

const sessionID = arg("session") ?? "cli"
const release = process.argv.includes("--release")
const minutes = Number(arg("minutes") ?? 30)
if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 24 * 60) {
  console.error("--minutes must be between 1 and 1440.")
  process.exit(1)
}
clearStaleSession()

if (release) {
  console.log(JSON.stringify(revokeSession(sessionID), null, 2))
  process.exit(0)
}

const apps = (arg("apps") ?? "")
  .split(",")
  .map((app) => app.trim())
  .filter(Boolean)
if (apps.length === 0) {
  console.error("Usage: src/policy/cli.ts --session <id> --apps <App1,App2> [--task <your request>] [--minutes 30] [--yes]")
  console.error("       src/policy/cli.ts --session <id> --release")
  process.exit(1)
}

const extras = (arg("extras") ?? "")
  .split(",")
  .map((extra) => extra.trim())
  .filter(Boolean)
const check = checkAccess({ sessionID, apps, extras })

if (check.lock && check.lock.sessionID !== sessionID) {
  console.error(`Screen is held by session ${check.lock.sessionID}. Release it first.`)
  process.exit(1)
}
const task = arg("task")
if (check.missing.length === 0) {
  // The user runs this command themselves, so a new --task is theirs.
  if (task) setTask(sessionID, task)
  console.log("Already approved for this session:", apps.join(", "))
  process.exit(0)
}

console.log(`Allow computer use to control: ${check.missing.join(", ")}`)
if (task) console.log(`Task: ${task}`)
for (const warning of check.warnings) console.log(`WARNING: ${warning}`)

let approved = process.argv.includes("--yes")
if (!approved) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise<string>((resolve) => {
    rl.question("Allow? [y/N] ", resolve)
  })
  rl.close()
  approved = ["y", "yes"].includes(answer.trim().toLowerCase())
}

if (!approved) {
  auditDecision("deny", sessionID, { apps: check.missing, reason: "cli_denied" })
  console.log("Denied.")
  process.exit(1)
}

console.log(
  JSON.stringify(
    grantAccess(
      { sessionID, apps, extras, task, approvedVia: process.argv.includes("--yes") ? "cli_yes_flag" : "cli_prompt" },
      { pid: 0, ttlMs: minutes * 60_000 },
    ),
    null,
    2,
  ),
)
