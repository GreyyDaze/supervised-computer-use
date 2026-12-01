import { test } from "node:test"
import assert from "node:assert/strict"
import { SessionBudget } from "../src/core/limits.ts"

test("the time budget counts only tool time, and reset starts it again", async () => {
  const budget = new SessionBudget(100, 50)
  await new Promise((resolve) => setTimeout(resolve, 80)) // setup or thinking: not counted
  budget.check()
  budget.addTime(80)
  assert.throws(() => budget.check(), /time budget exhausted.*tell the user/)
  budget.reset()
  budget.check()
})
