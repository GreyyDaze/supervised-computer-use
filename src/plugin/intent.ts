type TextPart = { type?: string; text?: string }

interface MessageLike {
  role?: string
  id?: string
  info?: { role?: string; id?: string }
  /** OpenCode 2.x context hook (LLM messages): a string or a list of parts. */
  content?: string | TextPart[]
  /** Session messages (older shape). */
  parts?: TextPart[]
  text?: string
}

function roleOf(message: MessageLike): string | undefined {
  return message.info?.role ?? message.role
}

/** The words of one message, in any shape OpenCode passes it. Text the app adds inside tags
 *  (such as <system-reminder>) is not the user's request. */
function textOf(message: MessageLike): string {
  const parts = Array.isArray(message.content) ? message.content : message.parts ?? []
  const joined =
    (typeof message.content === "string" ? message.content : "") ||
    parts
      .filter((part) => part && part.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string)
      .join(" ") ||
    message.text ||
    ""
  return joined.replace(/<([a-z][\w-]*)[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/\s+/g, " ").trim()
}

/** Pull the latest user instruction out of a context-hook message array. */
export function extractIntent(messages: unknown): string {
  if (!Array.isArray(messages)) return ""
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as MessageLike
    if (!message || roleOf(message) !== "user") continue
    const text = textOf(message)
    if (text) return text.slice(-400)
  }
  return ""
}

/** Which user message this is: its id, else how many user messages there are. A new user
 *  message starts a new task budget, even when its words repeat the last one ("keep going"). */
export function latestUserTurn(messages: unknown): string {
  if (!Array.isArray(messages)) return ""
  let count = 0
  let id = ""
  for (const raw of messages) {
    const message = raw as MessageLike
    if (!message || roleOf(message) !== "user" || !textOf(message)) continue
    count += 1
    id = message.info?.id ?? message.id ?? ""
  }
  return id || (count ? `#${count}` : "")
}
