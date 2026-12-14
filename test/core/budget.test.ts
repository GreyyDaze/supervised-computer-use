import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const data = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-budget-test-"))
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = data
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-budget-lock-"))

const budget = await import("../../src/policy/budget.ts")
const policy = await import("../../src/policy/index.ts")

test("budget: no limits until the user sets one", () => {
  if (!process.env.COMPUTER_USE_MAX_STEPS && !process.env.COMPUTER_USE_TIMEOUT_MS) {
    assert.equal(budget.budgetFor("never-set"), null)
  }
})

test("budget: time accepts seconds and minutes, steps are whole numbers", () => {
  assert.deepEqual(budget.parseBudgetArgs(["80", "10m"]), { scope: "global", steps: 80, seconds: 600 })
  assert.deepEqual(budget.parseBudgetArgs(["task", "60", "90s"]), { scope: "task", steps: 60, seconds: 90 })
  assert.deepEqual(budget.parseBudgetArgs(["task", "none"]), { scope: "task", off: true })
  assert.deepEqual(budget.parseBudgetArgs(["none"]), { scope: "global", off: true })
  assert.deepEqual(budget.parseBudgetArgs(["clear"]), { scope: "clear" })
  assert.throws(() => budget.parseBudgetArgs(["80"]), /Use: budget/)
  assert.throws(() => budget.parseBudgetArgs(["80", "soon"]), /Time must be/)
})

test("budget: none removes a task override and global default", () => {
  budget.setBudget("global", undefined, 40, 300)
  budget.setBudget("task", "unlimited", 100, 600)
  budget.setBudget("task", "unlimited", undefined, undefined, true)
  assert.equal(budget.budgetFor("unlimited"), null)
  budget.setBudget("global", undefined, undefined, undefined, true)
  assert.equal(budget.budgetFor("anyone"), null)
})

test("budget: a task override leaves the global default alone", () => {
  budget.setBudget("global", undefined, 80, 600)
  budget.setBudget("task", "budget-session", 100, 900)
  assert.deepEqual(budget.budgetFor("budget-session"), { steps: 100, seconds: 900 })
  assert.deepEqual(budget.budgetFor("other-session"), { steps: 80, seconds: 600 })
  budget.clearTaskBudget("budget-session")
  assert.deepEqual(budget.budgetFor("budget-session"), { steps: 80, seconds: 600 })
})

test("budget: limits keep a user command inside safe bounds", () => {
  budget.setBudget("task", "bounded", 9999, 99999)
  assert.deepEqual(budget.budgetFor("bounded"), { steps: 200, seconds: 1800 })
})

test("budget: the terminal command changes the same file as the slash command", () => {
  const shown = execFileSync(process.execPath, ["src/cli.ts", "budget"], {
    cwd: path.resolve("."), env: { ...process.env, SUPERVISED_COMPUTER_USE_DATA_DIR: data }, encoding: "utf8",
  })
  assert.match(shown, /Global default:/)
  const output = execFileSync(process.execPath, ["src/cli.ts", "budget", "task", "120", "8m", "--session", "cli-budget"], {
    cwd: path.resolve("."),
    env: { ...process.env, SUPERVISED_COMPUTER_USE_DATA_DIR: data },
    encoding: "utf8",
  })
  assert.match(output, /This task: 120 steps \/ 480s/)
  assert.deepEqual(budget.budgetFor("cli-budget"), { steps: 120, seconds: 480 })
  assert.ok(policy.taskStateFor("cli-budget"), "the command starts a fresh budget for the task")
})
