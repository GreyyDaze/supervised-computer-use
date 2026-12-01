import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import {
  PACKAGE_ROOT,
  install,
  parseInstallArgs,
  stripJsonComments,
  withAgentsBlock,
} from "../src/install/index.ts"

function tempProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "scu-install-"))
}
const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf8")
const base = { skipBuild: true, runtime: "/usr/local/bin/node" }

test("opencode: adds the plugin loader and a new config with the deny rule", () => {
  const dir = tempProject()
  const result = install({ ...base, target: "opencode", projectDir: dir })
  assert.match(read(dir, ".opencode/plugins/computer-use/index.ts"), /export \{ default \} from ".*src\/plugin\/index\.ts"/, "a clone uses the .ts source")
  const config = JSON.parse(read(dir, "opencode.jsonc"))
  assert.deepEqual(config.permissions, [{ action: "computer_core_*", resource: "*", effect: "deny" }])
  assert.equal(result.manual.length, 0)
  assert.match(result.next.join(" "), /\/computer-use on/)
})

test("opencode: running twice changes nothing", () => {
  const dir = tempProject()
  install({ ...base, target: "opencode", projectDir: dir })
  const second = install({ ...base, target: "opencode", projectDir: dir })
  assert.deepEqual(second.written, [])
  assert.equal(second.unchanged.length, 2)
})

test("opencode: plain JSON config keeps the user's settings and gains the rule", () => {
  const dir = tempProject()
  fs.writeFileSync(path.join(dir, "opencode.json"), JSON.stringify({ model: "x/y", permissions: [{ action: "bash", effect: "ask" }] }))
  install({ ...base, target: "opencode", projectDir: dir })
  const config = JSON.parse(read(dir, "opencode.json"))
  assert.equal(config.model, "x/y")
  assert.equal(config.permissions.length, 2)
  assert.ok(!fs.existsSync(path.join(dir, "opencode.jsonc")), "no second config file")
})

test("opencode: a config with comments is never rewritten; the user gets the exact line", () => {
  const dir = tempProject()
  const original = '{\n  // my notes\n  "$schema": "https://opencode.ai/config.json"\n}\n'
  fs.writeFileSync(path.join(dir, "opencode.jsonc"), original)
  const result = install({ ...base, target: "opencode", projectDir: dir })
  assert.equal(read(dir, "opencode.jsonc"), original)
  assert.match(result.manual[0], /computer_core_\*/)
})

test("opencode: someone else's plugin file is left alone", () => {
  const dir = tempProject()
  const file = path.join(dir, ".opencode/plugins/computer-use/index.ts")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, "export default {}\n")
  const result = install({ ...base, target: "opencode", projectDir: dir })
  assert.equal(fs.readFileSync(file, "utf8"), "export default {}\n")
  assert.equal(result.manual.length, 1)
})

test("freepi: MCP servers merged into an existing file, prompt and skill copied", () => {
  const dir = tempProject()
  fs.mkdirSync(path.join(dir, ".pi"))
  fs.writeFileSync(path.join(dir, ".pi/mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } }, keep: 1 }))
  install({ ...base, target: "freepi", projectDir: dir })
  const config = JSON.parse(read(dir, ".pi/mcp.json"))
  assert.deepEqual(Object.keys(config.mcpServers).sort(), ["computer_core", "computer_policy", "other"])
  assert.equal(config.keep, 1)
  assert.equal(config.mcpServers.computer_core.command, "/usr/local/bin/node")
  assert.ok(config.mcpServers.computer_policy.args[0].endsWith(path.join("adapters", "freepi", "policy-mcp.ts")))
  assert.ok(fs.existsSync(path.join(dir, ".pi/prompts/computer-use.md")))
  assert.ok(fs.existsSync(path.join(dir, ".agents/skills/computer-use/SKILL.md")))
})

test("freepi: a broken mcp.json is not wiped", () => {
  const dir = tempProject()
  fs.mkdirSync(path.join(dir, ".pi"))
  fs.writeFileSync(path.join(dir, ".pi/mcp.json"), "{ broken")
  const result = install({ ...base, target: "freepi", projectDir: dir })
  assert.equal(read(dir, ".pi/mcp.json"), "{ broken")
  assert.match(result.manual[0], /could not be read/)
})

test("freebuff: MCP config, skill and one AGENTS.md section, even when run twice", () => {
  const dir = tempProject()
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "# Mine\n\nKeep this.\n")
  install({ ...base, target: "freebuff", projectDir: dir })
  install({ ...base, target: "freebuff", projectDir: dir })
  const agents = read(dir, "AGENTS.md")
  assert.match(agents, /Keep this\./)
  assert.equal(agents.split("<!-- computer-use:start -->").length, 2)
  assert.ok(JSON.parse(read(dir, ".agents/mcp.json")).mcpServers.computer_core)
})

test("an old AGENTS.md section is replaced, not duplicated", () => {
  const old = "# A\n\n<!-- computer-use:start -->\nold text\n<!-- computer-use:end -->\n\nafter\n"
  const next = withAgentsBlock(old)
  assert.doesNotMatch(next, /old text/)
  assert.match(next, /after/)
  assert.match(next, /Never open, click or change macOS privacy/)
})

test("the macOS helper is built only when missing", { skip: process.platform !== "darwin" }, () => {
  const dir = tempProject()
  let builds = 0
  const missing = install({ target: "opencode", projectDir: dir, nativeBinary: path.join(dir, "nope"), buildNative: () => void builds++ })
  assert.equal(builds, 1)
  assert.match(missing.notes.join(" "), /built/)
  const present = path.join(dir, "helper")
  fs.writeFileSync(present, "")
  install({ target: "opencode", projectDir: dir, nativeBinary: present, buildNative: () => void builds++ })
  assert.equal(builds, 1)
  const failed = install({ target: "opencode", projectDir: dir, nativeBinary: path.join(dir, "nope"), buildNative: () => "Swift is not installed." })
  assert.match(failed.manual.join(" "), /Swift is not installed/)
})

test("refuses to install into the package itself", () => {
  assert.throws(() => install({ ...base, target: "opencode", projectDir: PACKAGE_ROOT }), /your own project/)
})

test("arguments", () => {
  assert.deepEqual(parseInstallArgs(["freepi", "--dir", "/x", "--no-build"]), { target: "freepi", projectDir: "/x", skipBuild: true })
  assert.throws(() => parseInstallArgs([]), /opencode \| freepi \| freebuff/)
  assert.throws(() => parseInstallArgs(["vim"]), /Say which agent/)
})

test("comment stripping keeps URLs inside strings", () => {
  const text = '{ "a": "https://x.y//z", /* c */ "b": 1 // d\n}'
  assert.deepEqual(JSON.parse(stripJsonComments(text)), { a: "https://x.y//z", b: 1 })
})

test("CLI: install runs end to end and prints next steps", () => {
  const dir = tempProject()
  const run = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "src/cli.ts"), "install", "freebuff", "--dir", dir, "--no-build"], { encoding: "utf8" })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /added\s+AGENTS\.md/)
  assert.match(run.stdout, /Next:/)
  const bad = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "src/cli.ts"), "install"], { encoding: "utf8" })
  assert.equal(bad.status, 2)
})

test("an installed package points every agent at compiled dist/*.js files", async () => {
  const { runnable, isInstalledPackage } = await import("../src/paths.ts")
  const root = path.join("/x", "node_modules", "supervised-computer-use")
  assert.ok(isInstalledPackage(root))
  assert.equal(runnable("core/index", root), path.join(root, "dist", "core", "index.js"))
  assert.ok(!isInstalledPackage(PACKAGE_ROOT))
  assert.equal(runnable("core/index"), path.join(PACKAGE_ROOT, "src", "core", "index.ts"))
})
