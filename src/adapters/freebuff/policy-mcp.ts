#!/usr/bin/env node
// Freebuff adapter: tool-level policy gate. Shared implementation in ../shared.
import { connectPolicyServer } from "../shared/policy-mcp.ts"

await connectPolicyServer({
  id: "computer-policy-freebuff",
  defaultSession: process.env.COMPUTER_USE_SESSION_ID ?? "freebuff",
  fallbackCommand:
    "node <project>/supervised-computer-use/src/policy/cli.ts --session freebuff --apps <App>",
})
