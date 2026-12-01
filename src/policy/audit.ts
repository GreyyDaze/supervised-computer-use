import fs from "node:fs"
import { AUDIT_FILE, POLICY_DATA_DIR } from "./paths.ts"

export type AuditKind = "approval" | "deny" | "grant" | "lock" | "release" | "tool"

export interface AuditEvent {
  ts: string
  kind: AuditKind
  sessionID?: string
  detail: Record<string, unknown>
}

export function appendAudit(
  event: Omit<AuditEvent, "ts"> & { ts?: string },
): void {
  fs.mkdirSync(POLICY_DATA_DIR, { recursive: true })
  const line: AuditEvent = { ts: event.ts ?? new Date().toISOString(), ...event }
  fs.appendFileSync(AUDIT_FILE, `${JSON.stringify(line)}\n`, "utf8")
}

export function readAudit(): AuditEvent[] {
  try {
    return fs
      .readFileSync(AUDIT_FILE, "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as AuditEvent]
        } catch {
          return []
        }
      })
  } catch {
    return []
  }
}
