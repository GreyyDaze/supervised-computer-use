// Smoke test: `node test/mcp-smoke.ts`
// Spawns the MCP server over stdio and exercises the full tool surface.
// Runs with COMPUTER_USE_DRY_RUN=1 and a temporary data/lock folder, so no
// input, clipboard write, or app launch reaches the real desktop, and the
// user's real grants and audit log are never touched. Perception (screenshots,
// OCR, window list) is real.
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js"

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-smoke-data-"))
const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-smoke-lock-"))
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = dataDir
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = lockDir
const policy = await import("../../src/policy/index.ts")

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["src/core/index.ts"],
  cwd: root,
  stderr: "inherit",
  env: {
    COMPUTER_USE_TOOLS: "full",
    ...getDefaultEnvironment(),
    SUPERVISED_COMPUTER_USE_DATA_DIR: dataDir,
    SUPERVISED_COMPUTER_USE_LOCK_DIR: lockDir,
    COMPUTER_USE_DRY_RUN: "1",
  },
})
type Result = Awaited<ReturnType<Client["callTool"]>>
const body = (result: Result) =>
  ((result.content as Array<{ text?: string }>)[0]?.text ?? "")
function expectRefused(label: string, result: Result, pattern: RegExp): void {
  assert.equal(result.isError, true, `${label} should be refused: ${body(result)}`)
  assert.match(body(result), pattern, label)
  console.log(`GATE OK: ${label} -> ${body(result).slice(0, 90)}`)
}
const client = new Client({ name: "computer-use-smoke", version: "1.0.0" })
const redact = (value: unknown) =>
  JSON.stringify(value).replace(/("data":")[^"]*"/, "$1<BASE64 omitted>\"")

await client.connect(transport)
const tools = await client.listTools()
console.log("TOOLS:", tools.tools.map((tool) => tool.name).join(", "))
assert.equal(tools.tools.length, 47, "tool count")

// ---- Browser handoff: web work goes to a browser MCP, never to computer use ----
const handoff = await client.callTool({
  name: "computer_handoff_browser",
  arguments: { task: "Find the weather for Singapore", url: "https://example.com" },
})
assert.notEqual(handoff.isError, true)
assert.match(body(handoff), /"handoff": "browser_mcp"/)
assert.match(body(handoff), /"computerUseAllowed": false/)
console.log("GATE OK: browser handoff ->", body(handoff).replace(/\s+/g, " ").slice(0, 90))

// ---- Gate: nothing gated runs without an approved session (fails closed) ----
const front = JSON.parse(
  body(await client.callTool({ name: "computer_frontmost_app", arguments: {} })),
) as { name: string; pid: number }
expectRefused(
  "click with no session",
  await client.callTool({ name: "computer_click", arguments: { frameId: "f", x: 1, y: 1 } }),
  /No active computer-use session/,
)
expectRefused(
  "clipboard read with no session",
  await client.callTool({ name: "computer_clipboard_read", arguments: {} }),
  /No active computer-use session/,
)
expectRefused(
  "launch with no session",
  await client.callTool({ name: "computer_launch_app", arguments: { identifier: "TextEdit" } }),
  /No active computer-use session/,
)

// ---- Gate: a session approved for another app cannot reach the frontmost app ----
policy.grantAccess({ sessionID: "smoke", apps: ["SmokeTestOnlyApp"] })
expectRefused(
  "type into unapproved frontmost app",
  await client.callTool({ name: "computer_type", arguments: { text: "should never be typed" } }),
  /not approved/,
)
expectRefused(
  "targetPID into unapproved app",
  await client.callTool({
    name: "computer_key",
    arguments: { key: "return", targetPID: front.pid },
  }),
  /not approved/,
)
expectRefused(
  "click_ref with no observed state",
  await client.callTool({ name: "computer_click_ref", arguments: { ref: "e1" } }),
  /Could not determine which app/,
)
expectRefused(
  "record outside temp",
  await client.callTool({
    name: "computer_record_render",
    arguments: { output: path.join(os.homedir(), "Desktop", "smoke.mp4") },
  }),
  /outside the allowed folders/,
)
policy.revokeSession("smoke")

for (const name of [
  "computer_permissions",
  "computer_list_apps",
  "computer_list_displays",
  "computer_list_windows",
  "computer_frontmost_app",
  "computer_cursor",
  "computer_status",
  "computer_record_status",
  "computer_memory_stats",
]) {
  const result = await client.callTool({ name, arguments: {} })
  console.log(name, JSON.stringify(result.content).slice(0, 400))
}

const windows = await client.callTool({ name: "computer_list_windows", arguments: {} })
console.log("computer_list_windows", JSON.stringify(windows.content).slice(0, 500))
const firstWindow = (JSON.parse((windows.content as Array<{ text?: string }>)[0]?.text ?? "{}") as {
  windows?: Array<{ windowId: number; title: string }>
}).windows?.[0]
if (firstWindow) {
  const windowShot = await client.callTool({
    name: "computer_capture_window",
    arguments: { windowId: firstWindow.windowId, maxDimension: 400 },
  })
  console.log("computer_capture_window", redact(windowShot.content).slice(0, 260))
}

const waitResult = await client.callTool({
  name: "computer_wait_for_window",
  arguments: { titleContains: "definitely-not-a-real-window", timeoutMs: 500, intervalMs: 100 },
})
console.log("computer_wait_for_window", JSON.stringify(waitResult.content).slice(0, 200))

policy.grantAccess({ sessionID: "smoke", apps: ["SmokeTestOnlyApp"] })
const recordStart = await client.callTool({
  name: "computer_record_start",
  arguments: { directory: "/tmp/computer-use-smoke-frames", fps: 10 },
})
console.log("computer_record_start", JSON.stringify(recordStart.content).slice(0, 250))
await new Promise((resolve) => setTimeout(resolve, 400))
const recordStop = await client.callTool({ name: "computer_record_stop", arguments: {} })
console.log("computer_record_stop", JSON.stringify(recordStop.content).slice(0, 250))
const render = await client.callTool({
  name: "computer_record_render",
  arguments: { output: "/tmp/computer-use-smoke.mp4" },
})
console.log("computer_record_render", JSON.stringify(render.content).slice(0, 250))
assert.match(body(render), /"rendered": true/, "recording renders inside /tmp")
policy.revokeSession("smoke")
const recalled = await client.callTool({
  name: "computer_recall",
  arguments: { intent: "save document", app: "TextEdit" },
})
console.log("computer_recall", JSON.stringify(recalled.content).slice(0, 250))

const replay = await client.callTool({
  name: "computer_replay",
  arguments: { dryRun: true, limit: 3 },
})
console.log("computer_replay", JSON.stringify(replay.content).slice(0, 300))

const shot = await client.callTool({
  name: "computer_screenshot",
  arguments: { maxDimension: 320, scanForInjection: true },
})
console.log("computer_screenshot", redact(shot.content).slice(0, 500))

const metadata = (shot.content as Array<{ type: string; text?: string }>).find(
  (part) => part.type === "text" && part.text?.startsWith("frame:"),
)
const frameId = metadata?.text?.match(/"frameId":"([^"]+)"/)?.[1]
if (frameId) {
  const zoom = await client.callTool({
    name: "computer_zoom",
    arguments: { frameId, x: 0, y: 0, width: 160, height: 100, maxDimension: 320 },
  })
  console.log("computer_zoom", redact(zoom.content).slice(0, 300))

  const ocr = await client.callTool({ name: "computer_ocr", arguments: { frameId } })
  console.log("computer_ocr", JSON.stringify(ocr.content).slice(0, 300))

  const found = await client.callTool({
    name: "computer_find_text",
    arguments: { frameId, query: "File", maxResults: 3 },
  })
  console.log("computer_find_text", JSON.stringify(found.content).slice(0, 350))

  const grid = await client.callTool({
    name: "computer_grid",
    arguments: { frameId, rows: 4, columns: 4 },
  })
  console.log("computer_grid", redact(grid.content).slice(0, 260))

  const verified = await client.callTool({
    name: "computer_verify_point",
    arguments: { frameId, x: 160, y: 20 },
  })
  console.log("computer_verify_point", JSON.stringify(verified.content).slice(0, 250))
}

// ---- Approved session, dry-run: allowed calls are logged, never executed ----
// Re-read the front app now: the user may have switched apps while the smoke test ran.
const frontNow = JSON.parse(body(await client.callTool({ name: "computer_frontmost_app", arguments: {} }))) as { name: string }
policy.grantAccess({ sessionID: "smoke", apps: [frontNow.name] })
const write = await client.callTool({
  name: "computer_clipboard_write",
  arguments: { text: "computer-use smoke test" },
})
assert.match(body(write), /"dryRun": true/, "clipboard write is dry-run")
const read = await client.callTool({ name: "computer_clipboard_read", arguments: {} })
assert.notEqual(read.isError, true, "clipboard read allowed in an approved session")
console.log("clipboard (dry-run write, real read):", body(write).slice(0, 60))
const approvedType = await client.callTool({
  name: "computer_type",
  arguments: { text: "dry-run only" },
})
// The frontmost app may be classified view-only (e.g. a browser); both outcomes prove the gate ran.
assert.match(body(approvedType), /dryRun|view-only|click-only/, body(approvedType))
console.log("approved type:", body(approvedType).slice(0, 80))
const audit = fs.readFileSync(path.join(dataDir, "core-audit.jsonl"), "utf8")
assert.equal(audit.includes("dry-run only"), false, "typed text must not be in the audit log")
assert.equal(audit.includes("computer-use smoke test"), false, "clipboard text must not be in the audit log")
policy.revokeSession("smoke")

const batch = await client.callTool({
  name: "computer_batch",
  arguments: {
    steps: [
      { method: "wait", params: { ms: 20 } },
      { method: "cursor_position" },
    ],
  },
})
console.log("computer_batch", JSON.stringify(batch.content).slice(0, 400))

await client.close()
