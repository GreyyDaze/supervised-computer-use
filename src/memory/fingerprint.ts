import { createHash } from "node:crypto"

const STOPWORDS = new Set([
  "a", "an", "and", "are", "the", "to", "for", "in", "on", "of", "with", "is",
  "it", "this", "that", "my", "please", "can", "you", "do", "me", "i", "we",
  "set", "make", "get", "show", "open", "use",
])

export function tokens(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((word) => word.length > 2 && !STOPWORDS.has(word))
        .map((word) => word.replace(/(s|es)$/, "")),
    ),
  ]
}

export function normalize(text: string): string {
  return tokens(text).join(" ")
}

export function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16)
}

export function axSignature(
  nodes: Array<{ role?: string; title?: string; value?: string }>,
  limit = 40,
): string {
  const parts = nodes
    .slice(0, limit)
    .map((node) => `${node.role ?? ""}|${node.title ?? ""}|${node.value ?? ""}`)
    .filter((part) => part.replace(/\|/g, "").length > 0)
  return hash(parts.join("\n"))
}

/** Token overlap (intersection over union). Deterministic and explainable. */
export function overlap(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0
  const setB = new Set(b)
  const shared = a.filter((token) => setB.has(token)).length
  const union = new Set([...a, ...b]).size
  return union === 0 ? 0 : shared / union
}

export function actionSignature(method: string, params: Record<string, unknown>): string {
  if (typeof params.windowId === "number") {
    const fields = [params.windowId, params.action, params.placement, params.displayId, params.x, params.y, params.width, params.height]
    return `${method}:${JSON.stringify(fields)}`
  }
  const target =
    params.label ??
    params.ref ??
    params.cell ??
    params.text ??
    params.key ??
    (typeof params.x === "number" && typeof params.y === "number"
      ? `${Math.round(params.x / 10) * 10}:${Math.round(params.y / 10) * 10}`
      : "")
  return `${method}:${String(target ?? "")}`
}
