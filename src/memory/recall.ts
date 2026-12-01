import { overlap, tokens } from "./fingerprint.ts"
import type { Experience } from "./schema.ts"

export interface RecallQuery {
  intent: string
  app?: string
  bundleID?: string
  appVersion?: string
  fingerprint?: { ocrText?: string; axSignature?: string }
  k?: number
}

export interface ScoredExperience {
  record: Experience
  score: number
  reasons: string[]
}

const MIN_SCORE = 0.35
const MIN_FINGERPRINT_OVERLAP = 0.35

function quality(record: Experience): number {
  const success = (record.successfulReplays + 1) / (record.successfulReplays + record.failedReplays + 2)
  const ageDays = (Date.now() - Date.parse(record.createdAt)) / 86_400_000
  const recency = Math.exp(-Math.max(0, ageDays) / 14)
  const usage = Math.min(record.uses, 5) / 5
  return 0.5 * success + 0.3 * recency + 0.2 * usage
}

export function recall(query: RecallQuery, experiences: Experience[]): ScoredExperience[] {
  const app = query.app?.toLowerCase()
  const bundle = query.bundleID?.toLowerCase()
  const intentTokens = tokens(query.intent)
  const ocrTokens = tokens(query.fingerprint?.ocrText ?? "")

  const scored: ScoredExperience[] = []
  for (const record of experiences) {
    if (app && !record.app.name.toLowerCase().includes(app) && !bundle) continue
    if (bundle && record.app.bundleID?.toLowerCase() !== bundle) continue
    if (query.appVersion && record.app.version && query.appVersion !== record.app.version) continue

    const recordOCR = tokens(record.fingerprint.ocrText ?? "")
    if (ocrTokens.length && recordOCR.length && overlap(ocrTokens, recordOCR) < MIN_FINGERPRINT_OVERLAP) {
      continue
    }

    const intentScore = overlap(intentTokens, tokens(record.intent))
    const parts: Array<{ weight: number; value: number }> = [
      { weight: 0.25, value: intentScore },
      { weight: 0.1, value: quality(record) },
    ]
    if (ocrTokens.length && recordOCR.length) {
      // The screen is a stronger signal than a paraphrased user intent.
      parts.push({ weight: 0.5, value: overlap(ocrTokens, recordOCR) })
    }
    if (query.fingerprint?.axSignature && record.fingerprint.axSignature) {
      parts.push({
        weight: 0.15,
        value: query.fingerprint.axSignature === record.fingerprint.axSignature ? 1 : 0,
      })
    }

    const totalWeight = parts.reduce((sum, part) => sum + part.weight, 0)
    const score = parts.reduce((sum, part) => sum + part.weight * part.value, 0) / totalWeight
    if (score < MIN_SCORE) continue

    scored.push({
      record,
      score: Number(score.toFixed(3)),
      reasons: [
        `intent=${intentScore.toFixed(2)}`,
        recordOCR.length ? `ocr=${overlap(ocrTokens, recordOCR).toFixed(2)}` : "ocr=n/a",
        `version=${record.app.version ?? "unknown"}`,
      ],
    })
  }

  const deduped = new Map<string, ScoredExperience>()
  for (const candidate of scored.sort((a, b) => b.score - a.score)) {
    const key = [
      tokens(candidate.record.intent).join(" "),
      candidate.record.choice.label ?? candidate.record.choice.ref ?? "",
      candidate.record.action.method,
    ].join("|")
    if (!deduped.has(key)) deduped.set(key, candidate)
  }

  return [...deduped.values()].slice(0, Math.min(3, Math.max(1, query.k ?? 3)))
}
