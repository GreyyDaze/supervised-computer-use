#!/usr/bin/env node
// free-pi / pi adapter: tool-level policy gate. Shared implementation in ../shared.
import { connectPolicyServer } from "../shared/policy-mcp.ts"

await connectPolicyServer({
  id: "computer-policy-freepi",
  defaultSession: process.env.COMPUTER_USE_SESSION_ID ?? "free-pi",
  fallbackCommand:
    "node <project>/supervised-computer-use/src/policy/cli.ts --session free-pi --apps <App>",
})
