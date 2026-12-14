// Click accuracy: how often a click planned from a screenshot lands on the
// element the agent meant, at native resolution and at a 1400px downscale.
//
//   node test/click-accuracy.ts [App]
//
// Needs Accessibility and Screen Recording for "Supervised Computer Use".
// It uses a temporary data folder and its own short-lived approval, so your
// real grants and logs are not touched. It never types. It re-observes before
// every target (actions can change the screen), verifies the element under the
// computed point, and clicks plain buttons only.
// Writes benchmarks/click-accuracy.json with one record per target - the raw
// proof behind the printed table.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const APP = process.argv[2] ?? "Finder"
const MAX_TARGETS = 20
const MIN_TARGETS = 5
/** Roles that are pressed, not list items (rows and cells are guarded by the item rule). */
const PRESSABLE = new Set([
  "AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXTab",
  "AXSegmentedControl", "AXMenuItem", "AXSwitch", "AXDisclosureTriangle",
])

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-click-data-"))
const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-click-lock-"))
process.env.SUPERVISED_COMPUTER_USE_DATA_DIR = dataDir
process.env.SUPERVISED_COMPUTER_USE_LOCK_DIR = lockDir
const policy = await import("../../src/policy/index.ts")

const log = (message: string) => console.error(`[click-accuracy] ${message}`)
type Result = Awaited<ReturnType<Client["callTool"]>>
const parts = (result: Result) => result.content as Array<{ type: string; text?: string }>
const body = (result: Result) => parts(result).map((part) => part.text ?? "").join("\n")
const json = (result: Result) => JSON.parse(body(result)) as Record<string, unknown>

interface FrameInfo {
  frameId: string
  originX: number
  originY: number
  pixelsPerPoint: number
}
function frameFrom(result: Result): FrameInfo {
  const line = parts(result).find((part) => part.type === "text" && part.text?.startsWith("frame: "))?.text ?? ""
  if (!line) throw new Error(`No frame in result: ${body(result)}`)
  return JSON.parse(line.slice("frame: ".length)) as FrameInfo
}

interface Target {
  ref: string
  name: string
  role: string
}
function namedTargets(tree: string): Target[] {
  const targets: Target[] = []
  const seen = new Set<string>()
  for (const line of tree.split("\n")) {
    const match = /^(\S+) \[(\w+)\] (.+)$/.exec(line.trim())
    if (!match) continue
    const [, ref, role, name] = match
    const clean = name.trim()
    if (!PRESSABLE.has(role) || !clean || clean === "[text]" || seen.has(clean)) continue
    seen.add(clean)
    targets.push({ ref, name: clean, role })
  }
  return targets.slice(0, MAX_TARGETS)
}
function findTarget(tree: string, name: string): Target | undefined {
  return namedTargets(tree).find((target) => target.name === name)
}

interface ClickRecord {
  resolution: "native" | "1400px"
  frameId: string
  ref: string
  name: string
  role: string
  pixelX: number
  pixelY: number
  found: boolean
  matchesExpect: boolean
  clicked: boolean
  postClickMatches?: boolean
  error?: string
}

const client = new Client({ name: "click-accuracy", version: "1.0.0" })
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: ["src/core/index.ts"],
    cwd: root,
    stderr: "inherit",
    env: {
      ...getDefaultEnvironment(),
      SUPERVISED_COMPUTER_USE_DATA_DIR: dataDir,
      SUPERVISED_COMPUTER_USE_LOCK_DIR: lockDir,
      // No real dialog may ever open during a benchmark.
      SUPERVISED_COMPUTER_USE_CONFIRM: "/usr/bin/false",
      COMPUTER_USE_HIDE_OTHERS: "0",
    },
  }),
)

// A hung native call must not leave the run hanging forever.
const watchdog = setTimeout(() => {
  console.error("[click-accuracy] Timed out after 15 minutes.")
  process.exit(3)
}, 15 * 60_000)

async function measure(): Promise<number> {
  const permissions = json(await client.callTool({ name: "computer_permissions", arguments: {} }))
  if (permissions.axTrusted !== true || permissions.screenRecordingAvailable !== true) {
    log("SKIP: needs Accessibility and Screen Recording for \"Supervised Computer Use\".")
    log("Grant them in System Settings > Privacy & Security (or run /supervised-computer-use on), then run this again.")
    return 2
  }

  policy.grantAccess(
    { sessionID: "click-accuracy", apps: [APP], approvedVia: "benchmark_script" },
    { pid: 0, ttlMs: 15 * 60_000 },
  )

  log(`opening ${APP}`)
  const launched = await client.callTool({ name: "computer_launch_app", arguments: { identifier: APP } })
  if (launched.isError) throw new Error(`Could not open ${APP}: ${body(launched)}`)
  const pid = Number(/"pid":(\d+)/.exec(body(launched))?.[1]) || undefined

  const observe = async () => {
    const result = await client.callTool({ name: "computer_observe", arguments: { appName: APP, maxDepth: 12, maxNodes: 800 } })
    if (result.isError) throw new Error(body(result))
    const tree = body(result)
    const stateId = /^stateId: (\S+)/m.exec(tree)?.[1]
    if (!stateId) throw new Error("The observation has no stateId.")
    return { stateId, tree }
  }

  log("observing")
  const first = await observe()
  let targetNames = namedTargets(first.tree).map((target) => target.name)
  if (targetNames.length < MIN_TARGETS) {
    // A freshly opened app may have no window yet. Ask it for one with its New command.
    log(`only ${targetNames.length} targets; sending cmd+n to open a window`)
    const created = await client.callTool({ name: "computer_key", arguments: { key: "cmd+n", ...(pid ? { targetPID: pid } : {}) } })
    if (!created.isError) targetNames = namedTargets((await observe()).tree).map((target) => target.name)
  }
  if (targetNames.length < MIN_TARGETS) {
    throw new Error(`Only ${targetNames.length} named pressable controls found in ${APP} (need ${MIN_TARGETS}). Try another app.`)
  }
  log(`${targetNames.length} targets: ${targetNames.join(", ")}`)

  const resolutions = [
    { resolution: "native" as const, maxDimension: undefined },
    { resolution: "1400px" as const, maxDimension: 1400 },
  ]

  const records: ClickRecord[] = []
  for (const { resolution, maxDimension } of resolutions) {
    for (const name of targetNames) {
      const record: ClickRecord = {
        resolution, frameId: "", ref: "", name, role: "",
        pixelX: 0, pixelY: 0, found: false, matchesExpect: false, clicked: false,
      }
      try {
        // Every action can change the screen, so each target starts from a fresh observation.
        const { stateId, tree } = await observe()
        const target = findTarget(tree, name)
        if (!target) throw new Error("The control is no longer on screen.")
        record.ref = target.ref
        record.role = target.role
        // A fresh frame per target: the helper keeps only the last 8 captures.
        const frame = frameFrom(await client.callTool({ name: "computer_screenshot", arguments: maxDimension ? { maxDimension } : {} }))
        record.frameId = frame.frameId

        // The element's center in global points, from its real AX frame.
        const batched = await client.callTool({
          name: "computer_batch",
          arguments: { steps: [{ method: "element_frame", params: { stateId, ref: target.ref } }] },
        })
        if (batched.isError) throw new Error(body(batched))
        const batchBody = json(batched) as { results?: Array<{ result?: Record<string, unknown> }> }
        const center = batchBody.results?.[0]?.result as { centerX?: number; centerY?: number } | undefined
        if (typeof center?.centerX !== "number" || typeof center?.centerY !== "number") {
          throw new Error("element_frame returned no center")
        }
        // Global points -> pixels of this exact frame (the coordinate binding under test).
        record.pixelX = Math.round((center.centerX - frame.originX) * frame.pixelsPerPoint)
        record.pixelY = Math.round((center.centerY - frame.originY) * frame.pixelsPerPoint)

        const verified = await client.callTool({
          name: "computer_verify_point",
          arguments: { frameId: frame.frameId, x: record.pixelX, y: record.pixelY, expect: name },
        })
        if (verified.isError) throw new Error(body(verified))
        const info = json(verified) as { found?: boolean; matchesExpect?: boolean }
        record.found = info.found === true
        record.matchesExpect = info.matchesExpect === true

        // Click only a verified plain button: popup and menu buttons would open menus.
        if (record.matchesExpect && target.role === "AXButton") {
          const clicked = await client.callTool({
            name: "computer_click",
            arguments: { frameId: frame.frameId, x: record.pixelX, y: record.pixelY, label: name },
          })
          if (clicked.isError) throw new Error(body(clicked))
          record.clicked = true
          const again = await client.callTool({
            name: "computer_verify_point",
            arguments: { frameId: frame.frameId, x: record.pixelX, y: record.pixelY, expect: name },
          })
          if (!again.isError) record.postClickMatches = (json(again) as { matchesExpect?: boolean }).matchesExpect === true
        }
      } catch (error) {
        record.error = error instanceof Error ? error.message : String(error)
      }
      records.push(record)
    }
    const rows = records.filter((row) => row.resolution === resolution)
    log(`${resolution}: ${rows.filter((row) => row.matchesExpect).length}/${rows.length} verified`)
  }

  const summary = resolutions.map(({ resolution }) => {
    const rows = records.filter((record) => record.resolution === resolution)
    const correct = rows.filter((record) => record.matchesExpect).length
    return { resolution, targets: rows.length, correct, accuracy: rows.length ? correct / rows.length : 0 }
  })

  console.log("\nresolution | targets | correct | accuracy")
  console.log("---|---|---|---")
  for (const row of summary) console.log(`${row.resolution} | ${row.targets} | ${row.correct} | ${row.accuracy.toFixed(3)}`)
  console.log("\ncorrect = the element under the planned point matched the target. A miss can mean the app does")
  console.log("not expose that control to the hit test, not only that the click would land elsewhere.")

  const output = {
    app: APP,
    machine: `${os.platform()} ${os.release()} (${os.arch()})`,
    node: process.version,
    date: new Date().toISOString(),
    targets: targetNames,
    summary,
    records,
  }
  fs.mkdirSync(path.join(root, "benchmarks"), { recursive: true })
  const file = path.join(root, "benchmarks", `click-accuracy-${APP.toLowerCase()}.json`)
  fs.writeFileSync(file, `${JSON.stringify(output, null, 2)}\n`)
  console.log(`\nRaw records: ${path.relative(root, file)}`)
  return 0
}

let code = 1
try {
  code = await measure()
} catch (error) {
  console.error(`[click-accuracy] failed: ${error instanceof Error ? error.message : String(error)}`)
} finally {
  clearTimeout(watchdog)
  await client.close()
  policy.revokeSession("click-accuracy")
}
process.exit(code)
