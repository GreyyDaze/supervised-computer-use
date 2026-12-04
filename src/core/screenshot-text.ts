import { maskSecrets } from "./shield.ts"

export function screenshotTextMode(setting = process.env.COMPUTER_USE_SCREENSHOT_TEXT): "none" | "target" | "all" {
  if (setting === "all") return "all"
  if (setting === undefined || setting === "target") return "target"
  return "none"
}

type Candidate = { id: number; variants: string[]; revealable?: boolean }

/** The helper already checked the geometry and secure fields. Decide which OCR boxes may be seen. */
export function safeScreenshotText(candidates: Candidate[]): Candidate[] {
  // Keep uncertain boxes as context: an uncertain label can still identify a nearby secret.
  for (const variant of [0, 1]) {
    const lines = candidates.map(({ variants }) => variants[variant] ?? variants[0] ?? "")
    const maskedLines = lines.map(maskSecrets)
    for (const separator of ["\n", " "]) {
      if (maskSecrets(lines.join(separator)) !== maskedLines.join(separator)) return []
    }
  }
  return candidates.filter(({ variants, revealable }) => revealable !== false && variants.length > 0 && variants.every((text) => text && maskSecrets(text) === text))
}
