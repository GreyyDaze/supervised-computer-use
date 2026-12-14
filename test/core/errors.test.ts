// Off-screen errors must tell the agent what to do next, not expose a raw AX message.
import test from "node:test"
import assert from "node:assert/strict"
import { actionableError } from "../../src/core/errors.ts"

test("an element with no frame points to the scroll tool", () => {
  const message = actionableError("not_found: Element e111 has no position/size attributes.")
  assert.match(message, /computer_scroll_to/)
  assert.match(message, /off-screen/)
})

test("missing on-screen text points to scrolling and re-observing", () => {
  const message = actionableError('No match for "Keyboard" on screen.')
  assert.match(message, /computer_scroll_to/)
  assert.match(message, /re-observe/)
})

test("no scroll container points to the app's own navigation", () => {
  const message = actionableError("failed: This element is not inside a scroll area.")
  assert.match(message, /sidebar, menu or search/)
})

test("ordinary errors and stale state keep their meaning", () => {
  assert.equal(actionableError("permission_missing: Not approved"), "permission_missing: Not approved")
  assert.match(actionableError("Stale state. Call get_app_state again."), /computer_observe/)
})
