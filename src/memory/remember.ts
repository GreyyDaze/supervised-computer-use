import fs from "node:fs"
import { CORE_AUDIT_FILE, appendExperience, appendNegative, loadNegatives, newID } from "./store.ts"
import { getObservation } from "./observed.ts"
import { scrubParams, type AppRef, type Experience, type NegativeExperience } from "./schema.ts"

interface VerifiedEvent {
  ts: string
  kind: string
  detail: {
    evidenceID?: string
    app?: AppRef
    intent?: string
    verifier?: string
    expectedText?: string
    diff?: { added: string[]; removed: string[] }
    choice?: { label?: string; ref?: string; method?: string }
    action?: { method: string; params: Record<string, unknown> }
  }
}

function readVerified(evidenceID: string): VerifiedEvent | undefined {
  try {
    return fs
      .readFileSync(CORE_AUDIT_FILE, "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const event = JSON.parse(line) as VerifiedEvent
          return event.kind === "verified" && event.detail?.evidenceID === evidenceID ? [event] : []
        } catch {
          return []
        }
      })
      .at(-1)
  } catch {
    return undefined
  }
}

/**
 * Anti-poisoning gate: the model cannot write memory with free-form text.
 * It must name an evidenceID from a typed verified event in the audit log.
 */
export function rememberFromEvidence(input: {
  evidenceID: string
  intent: string
  app?: string
}): { ok: boolean; record?: Experience; error?: string } {
  const event = readVerified(input.evidenceID)
  if (!event) {
    return { ok: false, error: "No verified evidence with that evidenceID. Nothing was written." }
  }
  const verifier = event.detail.verifier
  const VERIFIERS = ["expect", "diff", "ocr", "human"] as const
  if (!VERIFIERS.some((item) => item === verifier)) {
    return { ok: false, error: "Evidence is not a verified expect/diff/ocr result." }
  }
  const validVerifier = verifier as (typeof VERIFIERS)[number]
  if (!event.detail.action?.method) {
    return { ok: false, error: "Evidence has no recorded action." }
  }

  const observed = getObservation(input.app ?? event.detail.app?.name)
  const app: AppRef = {
    name: observed?.name ?? event.detail.app?.name ?? input.app ?? "unknown",
    bundleID: observed?.bundleID ?? event.detail.app?.bundleID,
    version: observed?.version ?? event.detail.app?.version,
  }
  if (app.name === "unknown") {
    return { ok: false, error: "Cannot attribute this evidence to an app. Observe an app first." }
  }

  const actionParams = scrubParams(event.detail.action.params ?? {})
  const choice: Experience["choice"] = {
    label:
      event.detail.choice?.label ??
      (typeof actionParams.label === "string" ? actionParams.label : undefined),
    ref:
      event.detail.choice?.ref ??
      (typeof actionParams.ref === "string" ? actionParams.ref : undefined),
    method: event.detail.choice?.method ?? event.detail.action.method,
  }

  const record: Experience = {
    id: newID(),
    schemaVersion: 1,
    app,
    intent: input.intent.trim().slice(0, 200),
    fingerprint: {
      ocrText: observed?.fingerprint.ocrText?.slice(0, 4000),
      ocrHash: observed?.fingerprint.ocrHash,
      axSignature: observed?.fingerprint.axSignature,
      windowTitle: observed?.fingerprint.windowTitle,
    },
    choice,
    action: {
      method: event.detail.action.method,
      params: actionParams,
    },
    outcome: {
      verified: true,
      verifier: validVerifier,
      expectedText: event.detail.expectedText,
      diff: event.detail.diff,
    },
    evidenceID: input.evidenceID,
    createdAt: new Date().toISOString(),
    uses: 0,
    successfulReplays: 0,
    failedReplays: 0,
  }
  appendExperience(record)
  return { ok: true, record }
}

export function recordNegative(input: {
  app: AppRef
  intent: string
  fingerprint?: Experience["fingerprint"]
  signature: string
  reason: NegativeExperience["reason"]
}): NegativeExperience {
  const record: NegativeExperience = {
    id: newID(),
    schemaVersion: 1,
    app: input.app,
    intent: input.intent.slice(0, 200),
    fingerprint: input.fingerprint ?? {},
    signature: input.signature,
    reason: input.reason,
    createdAt: new Date().toISOString(),
  }
  appendNegative(record)
  return record
}

/** Called before action execution. A matching recent negative refuses early. */
export function findBlockingNegative(input: {
  app?: string
  signature: string
}): NegativeExperience | undefined {
  const app = input.app?.toLowerCase()
  const cutoff = Date.now() - 14 * 86_400_000
  return loadNegatives().find(
    (record) =>
      Date.parse(record.createdAt) >= cutoff &&
      record.signature === input.signature &&
      (!app ||
        record.app.name.toLowerCase().includes(app) ||
        record.app.bundleID?.toLowerCase().includes(app)),
  )
}
