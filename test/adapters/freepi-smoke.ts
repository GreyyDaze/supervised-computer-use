// Manual adapter smoke test: `node test/freepi-smoke.ts`
// Confirms the free-pi policy MCP server exposes the gate tools.
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["src/adapters/freepi/policy-mcp.ts"],
  cwd: root,
  stderr: "inherit",
})
const client = new Client({ name: "freepi-adapter-smoke", version: "1.0.0" })

await client.connect(transport)
const tools = await client.listTools()
console.log("TOOLS:", tools.tools.map((tool) => tool.name).join(", "))
const status = await client.callTool({ name: "computer_policy_status", arguments: {} })
console.log("status:", JSON.stringify(status.content).slice(0, 400))
await client.close()
