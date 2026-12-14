import test from "node:test"
import assert from "node:assert/strict"
import {
  checkApps,
  classifyApp,
  grantsForSession,
  makeGrants,
  withoutSession,
  type Grant,
} from "../../src/plugin/permissions.ts"

test("browsers are view-only and terminals are click-only", () => {
  assert.equal(classifyApp("Safari").level, "view")
  assert.equal(classifyApp("iTerm").level, "click")
  assert.equal(classifyApp("TextEdit").level, "full")
})

test("powerful apps get sentinel warnings", () => {
  assert.match(classifyApp("Terminal").sentinel ?? "", /run commands/)
  assert.match(classifyApp("Finder").sentinel ?? "", /delete any file/)
  assert.match(classifyApp("System Settings").sentinel ?? "", /system settings/)
  assert.equal(classifyApp("TextEdit").sentinel, undefined)
})

test("checkApps reports only apps missing from this session's grants", () => {
  const grants: Grant[] = makeGrants(["TextEdit"], [], "a")
  const result = checkApps(["TextEdit", "Finder"], [...grants, ...makeGrants(["Finder"], [], "b")], "a")
  assert.deepEqual(result.missing, ["Finder"])
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /delete any file/)
})

test("grants are session-scoped", () => {
  const grants = [...makeGrants(["TextEdit"], [], "a"), ...makeGrants(["Safari"], [], "b")]
  assert.deepEqual(
    grantsForSession(grants, "a").map((grant) => grant.app),
    ["TextEdit"],
  )
  assert.deepEqual(
    withoutSession(grants, "a").map((grant) => grant.app),
    ["Safari"],
  )
})
