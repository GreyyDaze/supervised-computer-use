import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { parse } from "jsonc-parser"
import {
  PACKAGE_ROOT,
  install,
  parseInstallArgs,
  withAgentsBlock,
} from "../../src/install/index.ts"

function tempProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "scu-install-"))
}

function tempOpencodeProject(t: TestContext) {
  const root = tempProject()
  const dir = path.join(root, "project")
  fs.mkdirSync(dir)
  const previous = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = path.join(root, "config")
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
  })
  return { dir, globalDir: path.join(root, "config", "opencode") }
}

const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf8")
const base = { skipBuild: true, runtime: "/usr/local/bin/node" }
const toolBlock = { action: "computer_core_*", resource: "*", effect: "deny" }
const appApproval = { action: "computer_use", resource: "*", effect: "ask" }

test("opencode: installs the global approval rule and the project loader and tool block", (t) => {
  const { dir, globalDir } = tempOpencodeProject(t)
  const result = install({ ...base, target: "opencode", projectDir: dir })
  assert.match(read(dir, ".opencode/plugins/computer-use/index.ts"), /export \{ default \} from ".*src\/plugin\/index\.ts"/, "a clone uses the .ts source")
  assert.match(read(dir, ".opencode/plugins/computer-use/tui.ts"), /export \{ default \} from ".*src\/tui\/index\.tsx"/)
  assert.deepEqual(JSON.parse(read(dir, "opencode.jsonc")).permissions, [toolBlock])
  assert.deepEqual(JSON.parse(read(globalDir, "opencode.jsonc")).permissions, [appApproval])
  assert.equal(result.manual.length, 0)
  assert.match(result.next.join(" "), /\/supervised-computer-use on/)
})

test("opencode: running twice changes nothing", (t) => {
  const { dir } = tempOpencodeProject(t)
  install({ ...base, target: "opencode", projectDir: dir })
  const second = install({ ...base, target: "opencode", projectDir: dir })
  assert.deepEqual(second.written, [])
  assert.equal(second.unchanged.length, 4)
})

test("opencode: an existing global JSON config keeps its settings and gains the approval rule", (t) => {
  const { dir, globalDir } = tempOpencodeProject(t)
  fs.mkdirSync(globalDir, { recursive: true })
  const configFile = path.join(globalDir, "opencode.json")
  const shellRule = { action: "shell", resource: "*", effect: "ask" }
  const original = { model: "x/y", permissions: [shellRule] }
  fs.writeFileSync(configFile, JSON.stringify(original))
  install({ ...base, target: "opencode", projectDir: dir })
  assert.deepEqual(JSON.parse(read(globalDir, "opencode.json")), { ...original, permissions: [appApproval, shellRule] })
  assert.ok(!fs.existsSync(path.join(globalDir, "opencode.jsonc")), "no second global config file")
})

test("opencode: updates global and project JSONC while preserving comments and denials", (t) => {
  const { dir, globalDir } = tempOpencodeProject(t)
  fs.mkdirSync(globalDir, { recursive: true })
  const global = `{
  "permissions": [
    // Keep this app blocked.
    { "action": "computer_use", "resource": "Notes", "effect": "deny" },
  ],
}\n`
  const original = `{
  // Keep this URL.
  "$schema": "https://opencode.ai/config.json",
  "permissions": [
    // Block non-GUI tools during testing.
    { "action": "shell", "resource": "*", "effect": "deny" },
  ],
}\n`
  fs.writeFileSync(path.join(globalDir, "opencode.jsonc"), global)
  fs.writeFileSync(path.join(dir, "opencode.jsonc"), original)
  const result = install({ ...base, target: "opencode", projectDir: dir })
  const updatedGlobal = read(globalDir, "opencode.jsonc")
  assert.deepEqual(parse(updatedGlobal, [], { allowTrailingComma: true }).permissions, [
    appApproval,
    { action: "computer_use", resource: "Notes", effect: "deny" },
  ])
  assert.match(updatedGlobal, /\/\/ Keep this app blocked\./)
  const updated = read(dir, "opencode.jsonc")
  const config = parse(updated, [], { allowTrailingComma: true })
  assert.equal(config.$schema, "https://opencode.ai/config.json")
  assert.deepEqual(config.permissions, [
    { action: "shell", resource: "*", effect: "deny" },
    toolBlock,
  ])
  assert.match(updated, /\/\/ Keep this URL\./)
  assert.match(updated, /\/\/ Block non-GUI tools during testing\./)
  assert.equal(result.manual.length, 0)
  assert.deepEqual(install({ ...base, target: "opencode", projectDir: dir }).written, [])
})

test("opencode: a project with the tool block only needs the global approval rule", (t) => {
  const { dir, globalDir } = tempOpencodeProject(t)
  const original = JSON.stringify({ permissions: [toolBlock] })
  fs.writeFileSync(path.join(dir, "opencode.json"), original)
  const result = install({ ...base, target: "opencode", projectDir: dir })
  assert.equal(read(dir, "opencode.json"), original)
  assert.deepEqual(JSON.parse(read(globalDir, "opencode.jsonc")).permissions, [appApproval])
  assert.equal(result.manual.length, 0)
})

test("opencode: someone else's plugin file is left alone", (t) => {
  const { dir } = tempOpencodeProject(t)
  const file = path.join(dir, ".opencode/plugins/computer-use/index.ts")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, "export default {}\n")
  const result = install({ ...base, target: "opencode", projectDir: dir })
  assert.equal(fs.readFileSync(file, "utf8"), "export default {}\n")
  assert.equal(result.manual.length, 1)
})

test("opencode: preserves an existing custom terminal plugin", (t) => {
  const { dir } = tempOpencodeProject(t)
  const pluginDir = path.join(dir, ".opencode/plugins/computer-use")
  fs.mkdirSync(pluginDir, { recursive: true })
  fs.writeFileSync(path.join(pluginDir, "tui.tsx"), "export default {}\n")
  const result = install({ ...base, target: "opencode", projectDir: dir })
  assert.equal(read(pluginDir, "tui.tsx"), "export default {}\n")
  assert.ok(!fs.existsSync(path.join(pluginDir, "tui.ts")))
  assert.ok(result.manual.some((item) => item.includes("tui.tsx")))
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

test("the macOS helper is built only when missing", { skip: process.platform !== "darwin" }, (t) => {
  const { dir } = tempOpencodeProject(t)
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

test("opencode: malformed configs are left alone with instructions to add the rules", (t) => {
  const { dir, globalDir } = tempOpencodeProject(t)
  fs.mkdirSync(globalDir, { recursive: true })
  const original = '{ "permissions": ['
  fs.writeFileSync(path.join(dir, "opencode.jsonc"), original)
  fs.writeFileSync(path.join(globalDir, "opencode.jsonc"), original)
  const result = install({ ...base, target: "opencode", projectDir: dir })
  assert.equal(read(dir, "opencode.jsonc"), original)
  assert.equal(read(globalDir, "opencode.jsonc"), original)
  assert.ok(result.manual.some((item) => item.includes(path.join(dir, "opencode.jsonc")) && item.includes("computer_core_*")))
  assert.ok(result.manual.some((item) => item.includes(path.join(globalDir, "opencode.jsonc")) && item.includes("computer_use")))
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
  const { runnable, isInstalledPackage } = await import("../../src/paths.ts")
  const root = path.join("/x", "node_modules", "supervised-computer-use")
  assert.ok(isInstalledPackage(root))
  assert.equal(runnable("core/index", root), path.join(root, "dist", "core", "index.js"))
  assert.ok(!isInstalledPackage(PACKAGE_ROOT))
  assert.equal(runnable("core/index"), path.join(PACKAGE_ROOT, "src", "core", "index.ts"))
})
