interface MessageLike {
  role?: string
  info?: { role?: string }
  parts?: Array<{ type?: string; text?: string }>
  text?: string
}

/** Pull the latest user instruction out of a context-hook message array. */
export function extractIntent(messages: unknown): string {
  if (!Array.isArray(messages)) return ""
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as MessageLike
    const role = message.info?.role ?? message.role
    if (role !== "user") continue
    const text =
      (message.parts ?? [])
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join(" ") || message.text
    if (text) return text.slice(-400)
  }
  return ""
}
