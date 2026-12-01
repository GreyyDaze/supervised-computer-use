import fs from "node:fs"

/** Opt-in setup trace for debugging plugin loading: COMPUTER_USE_PLUGIN_TRACE=/path/to/file. */
export function trace(step: string, detail?: unknown): void {
  const file = process.env.COMPUTER_USE_PLUGIN_TRACE
  if (!file) return
  try {
    const extra = detail === undefined ? "" : ` ${detail instanceof Error ? detail.stack ?? detail.message : JSON.stringify(detail)}`
    fs.appendFileSync(file, `${new Date().toISOString()} pid=${process.pid} ${step}${extra}\n`)
  } catch {
    // Tracing must never affect the plugin.
  }
}
