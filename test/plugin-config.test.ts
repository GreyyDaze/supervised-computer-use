import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { resolveRuntime } from "../src/plugin/config.ts"

const nodeDir = path.dirname(process.execPath)

test("runtime: explicit override wins", () => {
  assert.equal(resolveRuntime({ OPENCODE_COMPUTER_USE_SERVER_BIN: "/x/bun" }, "/opt/opencode"), "/x/bun")
})

test("runtime: keeps node or bun when the plugin already runs in one", () => {
  assert.equal(resolveRuntime({}, "/usr/local/bin/node"), "/usr/local/bin/node")
  assert.equal(resolveRuntime({}, "/home/u/.bun/bin/bun"), "/home/u/.bun/bin/bun")
})

test("runtime: never uses the host binary (opencode) - finds node on PATH", () => {
  const got = resolveRuntime({ PATH: `/nonexistent${path.delimiter}${nodeDir}` }, "/opt/homebrew/bin/opencode")
  assert.equal(got, path.join(nodeDir, "node"))
})

test("runtime: falls back to plain node when PATH has none", () => {
  assert.equal(resolveRuntime({ PATH: "/nonexistent" }, "/opt/homebrew/bin/opencode"), "node")
})
