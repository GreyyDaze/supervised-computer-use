import { clarifyTaskItem, continueTask, setTask, taskStateFor } from "../policy/index.ts"

export const COMPUTER_USE_REQUEST = "supervised-computer-use"
export const COMPUTER_USE_NOTICE = "supervised-computer-use-notice"

// Recognize clear native-app and Desktop-item requests after the user enables computer use.
// Merely mentioning a desktop feature or asking how something works isn't a request to act.
const NATIVE_APPS = "Finder|TextEdit|Reminders|Notes|Calendar|System Settings|System Preferences|Preview app|Mail app"
const NATIVE_APP_REQUEST = new RegExp(
  String.raw`\b(?:in|into|to|from|using|open|launch)\s+(?:(?:the|my)\s+)?(?:(?:Apple|macOS|system)(?:['’]s)?\s+)?["“]?(?:${NATIVE_APPS})\b(?!\.\w|[/\\])`,
  "i",
)
const DESKTOP_ITEM_REQUEST = /\b(?:files?|folders?|documents?|images?|photos?|[\w-]+\.[a-z0-9]{1,8})\s+(?:on|from)\s+(?:my|the)\s+Desktop\b/i

export function isDesktopRequest(text: string): boolean {
  const request = text.trimStart()
  if (/^(?:how (?:do|can|should|would) I\b|how to\b|explain\b)/i.test(request)) return false
  return /^(?:please\s+)?use (?:supervised )?computer[- ]use\b/i.test(request) ||
    NATIVE_APP_REQUEST.test(request) || DESKTOP_ITEM_REQUEST.test(request)
}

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
  metadata?: Record<string, unknown>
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

function latestRequest(messages: unknown) {
  if (!Array.isArray(messages)) return undefined
  let count = 0
  let request: { intent: string; turn: string; computerUse: boolean } | undefined
  for (const raw of messages) {
    const message = raw as MessageLike
    // OpenCode presents synthetic messages to the context hook as user text.
    if (!message || roleOf(message) !== "user" || message.metadata?.[COMPUTER_USE_NOTICE] === true) continue
    const text = textOf(message)
    if (!text) continue
    count += 1
    const id = message.info?.id ?? message.id
    request = { intent: text.slice(-400), turn: id || `#${count}`, computerUse: message.metadata?.[COMPUTER_USE_REQUEST] === true }
  }
  return request
}

/** Pull the latest user instruction out of a context-hook message array. */
export function extractIntent(messages: unknown): string {
  return latestRequest(messages)?.intent ?? ""
}

/** A new user message has a new turn, even when its text repeats the last one. */
export function latestUserTurn(messages: unknown): string {
  return latestRequest(messages)?.turn ?? ""
}

/** A bare filename or quoted title is a reply only when the task is waiting for a name. The
 *  explicit `Item:` reply also works when the agent asked before trying to open the item. */
function clarifiedName(reply: string, awaitingItem: boolean | undefined): string | undefined {
  const explicit = /^item:\s*(.+)$/i.exec(reply)?.[1]
  if (!explicit && !awaitingItem) return undefined
  const answer = explicit ?? reply.replace(/^(?:use|it['’]s|it is)\s+/i, "")
  const quoted = /^["“'‘`]([^"”'’`]+)["”'’`]$/.exec(answer)?.[1]
  const bareFile = /^[\p{L}\p{N}_. -]+\.[a-z0-9]{1,8}$/iu.test(answer)
  const name = (quoted ?? (explicit || bareFile ? answer : undefined))?.trim()
  return name && name.length <= 120 && !/[\r\n]/.test(name) ? name : undefined
}

export function updateTaskFromMessages(sessionID: string, messages: unknown): string {
  const request = latestRequest(messages)
  if (!request) return ""
  const { intent, turn, computerUse } = request
  if (!sessionID) return intent
  const current = taskStateFor(sessionID)
  if (current?.turn === turn) return current.task
  // A continuation reply is not a new request: keep the task, its named items, and its budget.
  if (current?.task && !computerUse && /^(continue|go on|carry on|resume|go ahead|proceed|yes|ok(?:ay)?|y)\s*[.!]?$/i.test(intent) &&
      continueTask(sessionID, turn)) return current.task
  if (current?.task && !computerUse) {
    const name = clarifiedName(intent, current.awaitingItem)
    if (name && clarifyTaskItem(sessionID, current, turn, name)) return current.task
  }
  setTask(sessionID, intent, turn, undefined, { computerUse })
  return intent
}
