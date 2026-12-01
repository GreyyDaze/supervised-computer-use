#!/usr/bin/env node
/**
 * Agent-neutral policy service over newline-delimited JSON on stdio.
 *
 * Adapters (OpenCode plugin, free-pi adapter, future agent adapters) call:
 *   {"id":1,"method":"check","params":{"sessionID":"s1","apps":["TextEdit"]}}
 *   {"id":2,"method":"grant",...}   // adapter prompts the human first
 *   {"id":3,"method":"revoke",...}
 *
 * The service never renders a prompt and never imports an agent SDK.
 */
import { appendAudit } from "./audit.ts"
import {
  checkAccess,
  clearStaleSession,
  grantAccess,
  policyStatus,
  revokeSession,
} from "./index.ts"

function reply(id: number, result: unknown, error?: string): void {
  const body = error
    ? { id, ok: false, error: { code: "policy_error", message: error } }
    : { id, ok: true, result }
  process.stdout.write(`${JSON.stringify(body)}\n`)
}

function handle(method: string, params: Record<string, unknown>): unknown {
  const sessionID = typeof params.sessionID === "string" ? params.sessionID : ""
  const apps = Array.isArray(params.apps)
    ? params.apps.filter((value): value is string => typeof value === "string")
    : []
  const extras = Array.isArray(params.extras)
    ? params.extras.filter((value): value is string => typeof value === "string")
    : []

  switch (method) {
    case "check":
      if (!sessionID || apps.length === 0) throw new Error("check requires sessionID and apps")
      return checkAccess({ sessionID, apps, extras })
    case "grant":
      if (!sessionID || apps.length === 0) throw new Error("grant requires sessionID and apps")
      return grantAccess({
        sessionID,
        apps,
        extras,
        approvedVia: typeof params.approvedVia === "string" ? params.approvedVia : "policy_service",
      })
    case "revoke":
      if (!sessionID) throw new Error("revoke requires sessionID")
      return revokeSession(sessionID)
    case "status":
      return policyStatus(sessionID || undefined)
    case "clear_stale":
      return clearStaleSession()
    case "audit":
      appendAudit({
        kind: "tool",
        sessionID: sessionID || undefined,
        detail:
          params.detail && typeof params.detail === "object"
            ? (params.detail as Record<string, unknown>)
            : {},
      })
      return { recorded: true }
    default:
      throw new Error(`Unknown policy method: ${method}`)
  }
}

let buffer = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk: string) => {
  buffer += chunk
  let index: number
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let id = -1
    try {
      const request = JSON.parse(line) as {
        id?: number
        method?: string
        params?: Record<string, unknown>
      }
      if (typeof request.id !== "number" || typeof request.method !== "string") {
        throw new Error("Expected { id, method, params }")
      }
      id = request.id
      reply(id, handle(request.method, request.params ?? {}))
    } catch (error) {
      reply(id, null, error instanceof Error ? error.message : String(error))
    }
  }
})

clearStaleSession()
