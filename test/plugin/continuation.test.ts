import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const data = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-continue-test-"))
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = data
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-continue-lock-"))

const { updateTaskFromMessages } = await import("../../src/plugin/intent.ts")
const policy = await import("../../src/policy/index.ts")

const user = (id: string, text: string) => ({ role: "user", id, content: [{ type: "text", text }] })

test("a bare continuation keeps the task, its names, and the budget from reset", () => {
  const sessionID = "continue-session"
  const task = "Resize the black SVG file on the desktop to 200x200, then preview it."
  const first = [user("m1", task)]
  assert.equal(updateTaskFromMessages(sessionID, first), task)
  policy.grantAccess({ sessionID, apps: ["Finder"], task, targets: ["black.svg"] })

  policy.markTaskReleased(sessionID)
  const before = policy.taskStateFor(sessionID)!
  policy.startNewBudget(sessionID)
  const reset = policy.taskStateFor(sessionID)!
  assert.notEqual(reset.at, before.at)
  assert.equal(reset.released, true)

  assert.equal(updateTaskFromMessages(sessionID, [...first, user("m2", "continue")]), task)
  const after = policy.taskStateFor(sessionID)!
  assert.equal(after.task, task)
  assert.equal(after.at, reset.at, "the reset budget is not lost")
  assert.equal(after.released, false, "the agent can request access again")
  assert.deepEqual(after.targets, ["black.svg"])
  assert.equal(after.turn, "m2")
  assert.equal(updateTaskFromMessages(sessionID, [...first, user("m2", "continue")]), task, "replay is stable")
  policy.revokeSession(sessionID)
})

test("a real new request after a continuation still starts a new task", () => {
  const sessionID = "new-task-session"
  const old = "Resize the black SVG file on the desktop to 200x200, then preview it."
  updateTaskFromMessages(sessionID, [user("m1", old)])
  updateTaskFromMessages(sessionID, [user("m1", old), user("m2", "continue")])
  const before = policy.taskStateFor(sessionID)!
  const next = "Create a 2x2 table in Notes."
  assert.equal(updateTaskFromMessages(sessionID, [user("m1", old), user("m2", "continue"), user("m3", next)]), next)
  const after = policy.taskStateFor(sessionID)!
  assert.equal(after.task, next)
  assert.notEqual(after.at, before.at)
})
