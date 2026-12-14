import { test } from "node:test"
import assert from "node:assert/strict"
import { SessionBudget } from "../../src/core/limits.ts"

test("an unlimited budget never exhausts and reports no remaining limit", () => {
  const budget = new SessionBudget(Infinity, Infinity)
  budget.configure(Infinity, Infinity)
  for (let index = 0; index < 500; index++) budget.check()
  budget.addTime(60 * 60 * 1000)
  budget.check()
  assert.equal(budget.unlimited, true)
  assert.deepEqual(budget.remaining, { steps: null, seconds: null })
})

test("the time budget counts only tool time, and reset starts it again", async () => {
  const budget = new SessionBudget(100, 50)
  await new Promise((resolve) => setTimeout(resolve, 80)) // setup or thinking: not counted
  budget.check()
  budget.addTime(80)
  assert.throws(() => budget.check(), /time budget exhausted.*tell the user/)
  budget.reset()
  budget.check()
})
