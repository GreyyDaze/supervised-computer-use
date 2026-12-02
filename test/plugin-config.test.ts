import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { mcpServerConfig, resolveOptions, resolveRuntime } from "../src/plugin/config.ts"
import { isDesktopRequest } from "../src/plugin/intent.ts"
import { safetyInstructions } from "../src/plugin/safety.ts"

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

test("recognizes a desktop task after enabling computer use without redirecting coding or how-to questions", () => {
  assert.ok(isDesktopRequest("There's a TODO text file on the desktop listing some items. Help me add them to the system's Reminders."))
  assert.ok(isDesktopRequest("Create a table in Notes."))
  assert.ok(isDesktopRequest("Use computer use to look at my screen."))
  assert.ok(!isDesktopRequest("Review the latest changes in Notes.md."))
  assert.ok(!isDesktopRequest("How do I add a recurring task in Reminders?"))
  assert.ok(!isDesktopRequest("Review this repository."))
})

test("a desktop turn tells the model what the user asked for and how to request app approval without a search", () => {
  const tools = new Map([["computer_ctl_request_access", "tools.computer_ctl.request_access"]])
  const options = resolveOptions({ enabled: true })
  const instructions = safetyInstructions(options, tools, false, true)
  assert.match(instructions, /The user is asking you to use Supervised Computer Use for this task/)
  assert.match(instructions, /Start by requesting app approval: call `execute` and invoke `tools\.computer_ctl\.request_access`\. Skip tool discovery/)
  assert.doesNotMatch(safetyInstructions(options, tools, false), /The user is asking you to use Supervised Computer Use for this task/)
})

test("approved desktop tools use Code Mode and look up schemas only as needed", () => {
  const options = resolveOptions({ enabled: true })
  assert.equal(mcpServerConfig(options).codemode, true)
  const tools = new Map([
    ["computer_ctl_request_access", "tools.computer_ctl.request_access"],
    ["computer_core_computer_press", "tools.computer_core.computer_press"],
  ])
  const instructions = safetyInstructions(options, tools, false, true)
  assert.match(instructions, /use `search` in the `computer_core` namespace with the exact tool name/)
  assert.match(instructions, /tools\.computer_core\.computer_press with \{ name, open: true \}/)
  assert.doesNotMatch(instructions, /Start by requesting app approval|Call the listed `computer_core_\*` tools directly/)
})
