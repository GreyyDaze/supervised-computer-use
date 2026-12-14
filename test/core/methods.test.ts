// Keeps the operation-name lists in sync. A typo here would silently disable a
// safety check or a provider method, so it is checked like any other behavior.
import assert from "node:assert/strict"
import { test } from "node:test"
import { NATIVE_METHODS, PORTABLE_METHODS } from "../../src/providers/methods.ts"
import {
  APP_METHODS,
  INPUT_METHODS,
  SESSION_METHODS,
  SIDE_EFFECT_METHODS,
  WINDOW_INPUT_METHODS,
} from "../../src/core/security.ts"
import { BATCH_METHODS } from "../../src/core/limits.ts"

const native = new Set(NATIVE_METHODS)

test("the native method list has no duplicates", () => {
  assert.equal(native.size, NATIVE_METHODS.length)
})

test("portable providers only implement methods the native protocol knows", () => {
  for (const method of PORTABLE_METHODS) assert.ok(native.has(method), `unknown portable method: ${method}`)
})

test("every method the safety checks name exists in the protocol", () => {
  const groups = { INPUT_METHODS, WINDOW_INPUT_METHODS, SIDE_EFFECT_METHODS, APP_METHODS, SESSION_METHODS }
  for (const [group, methods] of Object.entries(groups)) {
    for (const method of methods) assert.ok(native.has(method), `${group} names an unknown method: ${method}`)
  }
})

test("window input is a subset of input", () => {
  for (const method of WINDOW_INPUT_METHODS) assert.ok(INPUT_METHODS.has(method), method)
})

test("batch steps are native methods, plus wait", () => {
  for (const method of BATCH_METHODS) {
    assert.ok(method === "wait" || native.has(method), `batch allows an unknown method: ${method}`)
  }
})
