export const SCHEMA_VERSION = 1

export interface AppRef {
  name: string
  bundleID?: string
  version?: string
}

export interface Fingerprint {
  ocrText?: string
  ocrHash?: string
  axSignature?: string
  windowTitle?: string
}

export interface Experience {
  id: string
  schemaVersion: 1
  app: AppRef
  intent: string
  fingerprint: Fingerprint
  choice: {
    label?: string
    ref?: string
    method: string
  }
  action: { method: string; params: Record<string, unknown> }
  outcome: {
    verified: true
    verifier: "expect" | "diff" | "ocr" | "human"
    expectedText?: string
    diff?: { added: string[]; removed: string[] }
  }
  evidenceID: string
  createdAt: string
  uses: number
  lastUsedAt?: string
  successfulReplays: number
  failedReplays: number
}

export interface NegativeExperience {
  id: string
  schemaVersion: 1
  app: AppRef
  intent: string
  fingerprint: Fingerprint
  signature: string
  reason: "refused" | "watchdog_stop" | "expect_failed" | "human_undo"
  createdAt: string
}

const DROP_KEYS = new Set(["frameId", "stateId", "screenshot", "image", "png", "data", "text", "find", "replace"])
const SECRET = /(password|passwd|secret|token|api[_-]?key|authorization|bearer)/i

/** Never let typed secrets or stale frame references into memory. */
export function scrubParams(params: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(params)) {
    if (DROP_KEYS.has(key) || SECRET.test(key)) continue
    if (typeof value === "string" && value.length > 200) continue
    output[key] = value
  }
  return output
}

export function isExperience(value: unknown): value is Experience {
  if (!value || typeof value !== "object") return false
  const record = value as Partial<Experience>
  return (
    record.schemaVersion === SCHEMA_VERSION &&
    typeof record.id === "string" &&
    typeof record.intent === "string" &&
    record.outcome?.verified === true
  )
}

export function isNegative(value: unknown): value is NegativeExperience {
  if (!value || typeof value !== "object") return false
  const record = value as Partial<NegativeExperience>
  return (
    record.schemaVersion === SCHEMA_VERSION &&
    typeof record.id === "string" &&
    typeof record.signature === "string" &&
    typeof record.reason === "string"
  )
}
