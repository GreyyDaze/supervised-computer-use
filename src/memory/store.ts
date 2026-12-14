import { maskSecrets } from "../core/shield.ts"
import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { POLICY_DATA_DIR } from "../policy/paths.ts"
import {
  isExperience,
  isNegative,
  type Experience,
  type NegativeExperience,
} from "./schema.ts"

// Memory lives beside the rest of the policy data, so the audit log the core
// writes and the one memory reads are the same file.
const DATA_DIR = POLICY_DATA_DIR

export const MEMORY_DIR =
  process.env.SUPERVISED_COMPUTER_USE_MEMORY_DIR ??
  path.join(DATA_DIR, "memory")

export const CORE_AUDIT_FILE = path.join(DATA_DIR, "core-audit.jsonl")

const EXPERIENCES = path.join(MEMORY_DIR, "experiences.jsonl")
const NEGATIVES = path.join(MEMORY_DIR, "negative.jsonl")
const MAX_RECORDS = 3_000
const MAX_PER_APP = 200
const TTL_DAYS = 30

function readLines(file: string): unknown[] {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)]
        } catch {
          return []
        }
      })
  } catch {
    return []
  }
}

function append(file: string, value: unknown): void {
  fs.mkdirSync(MEMORY_DIR, { recursive: true })
  // Filtered before it is saved: no secret reaches memory.
  fs.appendFileSync(file, `${maskSecrets(JSON.stringify(value))}\n`, "utf8")
}

function rewrite(file: string, values: unknown[]): void {
  fs.mkdirSync(MEMORY_DIR, { recursive: true })
  fs.writeFileSync(file, values.map((value) => maskSecrets(JSON.stringify(value))).join("\n") + "\n", "utf8")
}

export function loadExperiences(): Experience[] {
  return readLines(EXPERIENCES).filter(isExperience)
}

export function loadNegatives(): NegativeExperience[] {
  return readLines(NEGATIVES).filter(isNegative)
}

export function appendExperience(experience: Experience): void {
  append(EXPERIENCES, experience)
}

export function appendNegative(negative: NegativeExperience): void {
  append(NEGATIVES, negative)
}

export function newID(): string {
  return randomUUID()
}

/** Prune expired, over-cap, and duplicate records. Keeps newest per intent. */
export function compact(): { removed: number; remaining: number } {
  const cutoff = Date.now() - TTL_DAYS * 86_400_000
  const fresh = loadExperiences().filter(
    (entry) => Date.parse(entry.createdAt) >= cutoff,
  )
  const byApp = new Map<string, Experience[]>()
  for (const entry of fresh) {
    const app = entry.app.bundleID ?? entry.app.name
    const list = byApp.get(app) ?? []
    list.push(entry)
    byApp.set(app, list)
  }
  const kept: Experience[] = []
  for (const list of byApp.values()) {
    list.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const seen = new Set<string>()
    let count = 0
    for (const entry of list) {
      const key = `${entry.intent.toLowerCase()}|${entry.choice.label ?? ""}|${entry.action.method}`
      if (seen.has(key) || count >= MAX_PER_APP) continue
      seen.add(key)
      kept.push(entry)
      count += 1
    }
  }
  kept.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const final = kept.slice(0, MAX_RECORDS)
  const negatives = loadNegatives().filter((entry) => Date.parse(entry.createdAt) >= cutoff)
  rewrite(EXPERIENCES, final)
  rewrite(NEGATIVES, negatives)
  return {
    removed: loadExperiences().length - final.length + (loadNegatives().length - negatives.length),
    remaining: final.length + negatives.length,
  }
}

export function forget(filter: { app?: string; intent?: string }): number {
  const app = filter.app?.toLowerCase()
  const intent = filter.intent?.toLowerCase()
  const matches = (record: { app: { name: string }; intent: string }) =>
    (!app || record.app.name.toLowerCase().includes(app)) &&
    (!intent || record.intent.toLowerCase().includes(intent))
  const experiences = loadExperiences().filter((entry) => !matches(entry))
  const negatives = loadNegatives().filter((entry) => !matches(entry))
  rewrite(EXPERIENCES, experiences)
  rewrite(NEGATIVES, negatives)
  return experiences.length + negatives.length
}

export function memoryStats() {
  const experiences = loadExperiences()
  const negatives = loadNegatives()
  const perApp: Record<string, number> = {}
  for (const entry of experiences) {
    const app = entry.app.name
    perApp[app] = (perApp[app] ?? 0) + 1
  }
  return {
    directory: MEMORY_DIR,
    experiences: experiences.length,
    negatives: negatives.length,
    perApp,
    lastCompacted: fs.existsSync(path.join(MEMORY_DIR, "index.json"))
      ? fs.statSync(path.join(MEMORY_DIR, "index.json")).mtime.toISOString()
      : null,
  }
}
