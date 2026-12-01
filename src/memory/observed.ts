import type { AppRef, Fingerprint } from "./schema.ts"

interface Observation extends AppRef {
  fingerprint: Fingerprint
  updatedAt: string
}

/** Per-process cache of the last observed state, keyed by app name. Filled by
 *  computer_observe / computer_ocr and consumed by computer_remember. */
const observations = new Map<string, Observation>()

function key(name: string): string {
  return name.toLowerCase()
}

export function setObservation(app: AppRef, patch: Partial<Fingerprint>): void {
  if (!app.name) return
  const previous = observations.get(key(app.name))
  observations.set(key(app.name), {
    ...app,
    ...previous,
    fingerprint: { ...previous?.fingerprint, ...patch },
    updatedAt: new Date().toISOString(),
  })
}

export function getObservation(name?: string): Observation | undefined {
  if (!name) return undefined
  return observations.get(key(name))
}

export function currentApp(): AppRef | undefined {
  const entries = [...observations.values()].sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt),
  )
  const latest = entries[0]
  return latest ? { name: latest.name, bundleID: latest.bundleID, version: latest.version } : undefined
}
