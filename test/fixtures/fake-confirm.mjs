#!/usr/bin/env node
// Stands in for osascript's dialog in tests. FAKE_CONFIRM_ANSWER: yes | no | timeout.
// The last two arguments are the "no" and "yes" button names; the one before is the message.
import fs from "node:fs"
const args = process.argv.slice(2)
const [message, no, yes] = args.slice(-3)
if (process.env.FAKE_CONFIRM_LOG) fs.appendFileSync(process.env.FAKE_CONFIRM_LOG, `${JSON.stringify({ message, no, yes })}\n`)
const answer = process.env.FAKE_CONFIRM_ANSWER ?? "no"
setTimeout(() => {
  process.stdout.write(answer === "yes" ? yes : answer === "timeout" ? "timeout" : no)
  process.exit(0)
}, Number(process.env.FAKE_CONFIRM_DELAY ?? 0))
