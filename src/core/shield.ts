/**
 * What the model may see. Observation is structural by default: refs, roles and the names of
 * controls, never the text people write. Text is released only when the user's own task asks to
 * read a named item, and then capped and filtered for secrets.
 *
 * The rules use macOS accessibility roles and fixed secret patterns only: no app, page or site
 * names. An unknown role keeps its ref and role and loses its text (fail closed). Screenshots are
 * handled in the helper, which blacks out all text before an image is encoded.
 */

export const HIDDEN = "[text]"
export const SECRET = "[hidden: looks like a secret]"

// ---------------------------------------------------------------------------
// Secret patterns (fixed, app-independent)
// ---------------------------------------------------------------------------

const KEY_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[^"]*?(?:-----END [A-Z ]*PRIVATE KEY-----|(?=")|$)/g,
  /\b(?:sk|pk|rk)-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/g, // OpenAI, Anthropic, Stripe
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, // Stripe
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS access key id
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAIza[A-Za-z0-9_-]{30,}/g, // Google
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
]

/** "password: x", "api key = x", "pin is 1234": the value after a secret label. The value stops
 *  at quotes and commas, so masking a JSON line keeps it valid JSON. */
const LABELLED =
  /\b(pass(?:word|code|phrase)?|pwd|pin|otp|secret|token|api[ _-]?key|access[ _-]?key|private[ _-]?key|client[ _-]?secret|cvv|cvc|security code)\b(\s*(?:is\s+|[=:])\s*)([A-Za-z0-9][^\s"',;{}[\]]{2,})/gi

// Not after a decimal point or another digit: "672.6097413016486" is a coordinate, not a card.
const CARD = /(?<![\d.])\b(?:\d[ -]?){13,19}\b/g
const LONG_TOKEN = /[A-Za-z0-9_+=-]{24,}/g
const ID_FIELD = /"[A-Za-z]*(?:ID|Id|id)"\s*:\s*"$/

function luhn(digits: string): boolean {
  let sum = 0
  let double = false
  for (let index = digits.length - 1; index >= 0; index--) {
    let digit = Number(digits[index])
    if (double) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
    double = !double
  }
  return sum % 10 === 0
}

/** Random-looking: upper, lower and digits mixed, and varied. UUIDs and hex hashes stay. */
function looksRandom(token: string): boolean {
  if (!/[a-z]/.test(token) || !/[A-Z]/.test(token) || !/\d/.test(token)) return false
  const counts = new Map<string, number>()
  for (const char of token) counts.set(char, (counts.get(char) ?? 0) + 1)
  let entropy = 0
  for (const count of counts.values()) {
    const share = count / token.length
    entropy -= share * Math.log2(share)
  }
  return entropy >= 3.5
}

/** 12 or more short lowercase words in a row: the shape of a wallet recovery phrase. */
const PHRASE = /\b(?:[a-z]{3,8}\s+){11,23}[a-z]{3,8}\b/g
const PHRASE_HINT = /\b(seed|recovery|mnemonic|wallet|secret)\b/i

export function maskSecrets(text: string): string {
  if (!text) return text
  let out = text
  for (const pattern of KEY_PATTERNS) out = out.replace(pattern, SECRET)
  out = out.replace(LABELLED, (_match, label: string, gap: string) => `${label}${gap}${SECRET}`)
  out = out.replace(CARD, (match) => {
    const digits = match.replace(/\D/g, "")
    return digits.length >= 13 && digits.length <= 19 && luhn(digits) ? SECRET : match
  })
  // Values of id fields ("sessionID": "ses_…") are identifiers, not secrets. Known key formats
  // above still apply to them.
  out = out.replace(LONG_TOKEN, (match, offset: number, whole: string) =>
    looksRandom(match) && !ID_FIELD.test(whole.slice(Math.max(0, offset - 40), offset)) ? SECRET : match,
  )
  if (PHRASE_HINT.test(out.replaceAll(SECRET, ""))) out = out.replace(PHRASE, SECRET)
  return out
}

function cap(text: string, max: number): string {
  const masked = maskSecrets(text)
  return masked.length > max ? `${masked.slice(0, max)}…` : masked
}

// ---------------------------------------------------------------------------
// Task scope: from the user's own words, no dialog
// ---------------------------------------------------------------------------

export type ScopeKind = "read" | "open" | "create" | "none"
export interface Scope {
  kind: ScopeKind
  /** Lower-case names of the items the task names. */
  targets: string[]
}

const READ_VERBS = /\b(read|summari[sz]e|summary|find|search|look\s+up|extract|quote|what\s+(?:does|do|is|are|was)|tell\s+me|list\s+(?:the|all|my))\b/i
const OPEN_VERBS = /\b(open|edit|update|change|append|rename|move|delete|remove|go\s+to|show)\b/i
const CREATE_VERBS = /\b(create|make|new|insert|fill|add|write|type|set|compose|draft|resize|turn|enable|disable)\b/i

/** Words that never name an item: articles, kinds of thing, file types, task verbs, the machine itself. */
const NOT_A_NAME = new Set([
  "a", "an", "the", "my", "our", "your", "this", "that", "these", "those", "new", "old", "existing", "following", "some", "any", "each", "every", "all", "of", "in", "on", "to", "for", "with", "from", "and", "or", "them", "it",
  "system", "mac", "computer", "desktop", "local", "saved", "same", "other", "another",
  "text", "txt", "pdf", "svg", "csv", "doc", "docx", "png", "jpg", "jpeg", "md", "json", "plain", "rich",
  "file", "files", "note", "notes", "document", "documents", "folder", "folders", "list", "lists", "item", "items", "email", "emails", "message", "messages", "reminder", "reminders", "sheet", "spreadsheet", "image", "photo", "picture",
  "open", "read", "create", "make", "add", "find", "show", "edit", "delete", "remove", "update", "change", "move", "rename", "write", "help", "please", "then", "into", "called", "named", "titled",
])
const ITEM_KIND = "file|note|document|doc|folder|list|email|message|reminder|sheet|spreadsheet|image|photo|picture"
const FILE_EXTENSION = /(?<=.)\.[a-z0-9]{1,8}$/i

export function itemStem(name: string): string {
  return name.normalize("NFC").trim().toLowerCase().replace(FILE_EXTENSION, "")
}

/** A bare name can match a filename stem. An extension supplied by the user is specific. */
export function matchesItemName(label: string | undefined, name: string): boolean {
  const target = name.normalize("NFC").trim().toLowerCase()
  const actual = label?.normalize("NFC").trim().toLowerCase()
  return !!actual && !!target && (actual === target || (!FILE_EXTENSION.test(target) && itemStem(actual) === target))
}

/**
 * Names of the items the user's own words point at: quoted text, file names with an extension, and
 * the word in front of "file", "note", "folder"... ("a TODO text file" -> todo, "the black SVG file"
 * -> black). Taken from the user's request only, so the model never has to pass them and cannot
 * add one the user did not say.
 */
export function namesInRequest(task: string | undefined): string[] {
  const text = (task ?? "").trim()
  if (!text) return []
  const names = new Set<string>()
  const add = (value: string) => {
    const name = value.normalize("NFC").trim().toLowerCase().replace(/^[^\p{L}\p{N}.]+|[^\p{L}\p{N}]+$/gu, "")
    if (name.length < 3 || name.length > 80 || NOT_A_NAME.has(itemStem(name))) return
    names.add(name)
  }
  for (const match of text.matchAll(/["“”'‘’`]([^"“”'‘’`\n]{2,80})["“”'‘’`]/g)) add(match[1])
  // Quoted filenames with spaces were already added above; don't also allow their last word.
  const unquoted = text.replace(/["“][^"”\n]*["”]|`[^`\n]*`|(?<!\w)['‘][^'’\n]*['’](?!\w)/g, " ")
  for (const match of unquoted.matchAll(/(?<![\p{L}\p{N}_.-])[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.[a-z0-9]{1,8}(?![\p{L}\p{N}_-])/giu)) add(match[0])
  // Only the word right in front of the kind ("TODO file", "black SVG file"): a file-type word is
  // skipped to reach the name; articles, prepositions and verbs end the search.
  const FILE_TYPE = new Set(["text", "txt", "pdf", "svg", "csv", "doc", "docx", "png", "jpg", "jpeg", "md", "json", "plain", "rich"])
  const before = new RegExp(`\\b((?:[A-Za-z0-9_-]+\\s+){0,2}?[A-Za-z0-9_-]+)\\s+(?:${ITEM_KIND})s?\\b`, "gi")
  for (const match of text.matchAll(before)) {
    const words = match[1].split(/\s+/).map((word) => word.toLowerCase().replace(/'s$/, ""))
    while (words.length && FILE_TYPE.has(words[words.length - 1])) words.pop()
    const last = words[words.length - 1]
    if (last && !NOT_A_NAME.has(last)) add(last)
  }
  return [...names].slice(0, 10)
}

/**
 * Scope comes from the names the user's own request contains (namesInRequest) plus any the model
 * passed that the request also contains. No targets means no user item may be opened or read.
 */
export function taskScope(task: string | undefined, targets: string[] = [], clarified: string[] = []): Scope {
  const words = (task ?? "").trim()
  if (!words) return { kind: "none", targets: [] }
  const kind: ScopeKind = READ_VERBS.test(words)
    ? "read"
    : OPEN_VERBS.test(words)
      ? "open"
      : CREATE_VERBS.test(words)
        ? "create"
        : "none"
  // Names the user's own sentence points at count too: the model need not repeat them.
  const names = namesInRequest(words)
  const answers = clarified.map((value) => value.normalize("NFC").trim().toLowerCase())
  const extensions = answers.filter((name) => FILE_EXTENSION.test(name))
  const specified = [...extensions, ...names.filter((name) =>
    FILE_EXTENSION.test(name) && !extensions.some((answer) => itemStem(name) === itemStem(answer)),
  )]
  const candidates = [...answers, ...targets.map((value) => value.normalize("NFC").trim().toLowerCase()), ...names]
  const matching = candidates.filter((name) =>
    specified.includes(name) || !specified.some((specific) => itemStem(name) === itemStem(specific)),
  )
  return { kind, targets: [...new Set(matching)] }
}

/** Text in a control can include a name. Item labels themselves use exact name matching. */
export function mentionsTarget(text: string | undefined, scope: Scope): boolean {
  if (!text) return false
  const lower = text.toLowerCase()
  return scope.targets.some((target) => lower.includes(target))
}

export function namesTarget(label: string | undefined, scope: Scope): boolean {
  return scope.targets.some((target) => matchesItemName(label, target))
}

// ---------------------------------------------------------------------------
// Skeleton: the accessibility tree without people's text
// ---------------------------------------------------------------------------

export interface AXNode {
  ref: string
  role: string
  subrole?: string
  title?: string
  description?: string
  value?: string
  children?: string[]
  finderFileList?: boolean
  [key: string]: unknown
}

/** Their subtree is what people wrote: documents, notes, web pages, message bodies. */
const CONTENT_ROOTS = new Set(["AXTextArea", "AXWebArea"])
/** Their value is what people typed. */
const TYPED_VALUE = new Set(["AXTextField", "AXComboBox", "AXSearchField", "AXSecureTextField"])
/** Controls and containers: their names are the app's own labels. */
const STRUCTURAL = new Set([
  "AXApplication", "AXWindow", "AXSheet", "AXDialog", "AXDrawer", "AXPopover", "AXGroup", "AXSplitGroup",
  "AXSplitter", "AXScrollArea", "AXScrollBar", "AXToolbar", "AXTabGroup", "AXTab", "AXButton",
  "AXRadioButton", "AXRadioGroup", "AXCheckBox", "AXPopUpButton", "AXMenuButton", "AXMenu", "AXMenuBar",
  "AXMenuBarItem", "AXMenuItem", "AXList", "AXOutline", "AXTable", "AXBrowser", "AXColumn", "AXRow",
  "AXCell", "AXDisclosureTriangle", "AXSlider", "AXIncrementor", "AXStepper", "AXValueIndicator",
  "AXProgressIndicator", "AXBusyIndicator", "AXLevelIndicator", "AXRelevanceIndicator", "AXColorWell",
  "AXImage", "AXHeading", "AXLink", "AXStaticText", "AXLayoutArea", "AXLayoutItem", "AXHandle",
  "AXGrowArea", "AXRuler", "AXSegmentedControl", "AXDockItem", "AXDateField", "AXTimeField",
  ...TYPED_VALUE,
])
/** Their value is a state (on/off, a number, a choice), not writing. */
const STATE_VALUE = new Set([
  "AXCheckBox", "AXRadioButton", "AXSlider", "AXIncrementor", "AXStepper", "AXPopUpButton",
  "AXValueIndicator", "AXProgressIndicator", "AXLevelIndicator", "AXTab", "AXDisclosureTriangle",
  "AXMenuButton", "AXColorWell", "AXSegmentedControl", "AXDateField", "AXTimeField",
])
/** A list row's first label is its name; later labels are previews, dates, snippets. */
const ROW_ROLES = new Set(["AXRow", "AXCell", "AXOutlineRow", "AXLayoutItem"])
/** Lists of people's own items: notes, emails, files, reminders, messages. Their rows stay
 *  nameless and closed unless the task names the item. An outline is navigation (a sidebar). */
const ITEM_LISTS = new Set(["AXTable", "AXList", "AXBrowser", "AXLayoutArea"])
const NAVIGATION_LISTS = new Set(["AXOutline"])

/** From an element's role and its parents' roles (nearest first): is it one of the user's
 *  items in a list (or the list itself)? Rows inside a document are content, handled elsewhere. */
export function isListItem(role: string | undefined, ancestors: string[] | undefined): boolean {
  const chain = [role ?? "", ...(ancestors ?? [])]
  if (chain.some((entry) => CONTENT_ROOTS.has(entry))) return false
  const list = chain.find((entry) => ITEM_LISTS.has(entry) || NAVIGATION_LISTS.has(entry))
  return !!list && ITEM_LISTS.has(list)
}

/** An item may be shown and touched when it is empty (a new item), named by the task, or holds
 *  text the agent typed itself. */
export function itemAllowed(label: string | undefined, scope: Scope, typed?: (text: string) => boolean): boolean {
  const clean = label?.trim()
  return !clean || namesTarget(clean, scope) || !!typed?.(clean)
}

/** The name is the item's title or first label; later cells are often dates or previews. */
export function itemLabel(ref: string, byRef: Map<string, AXNode>, depth = 0): string | undefined {
  const node = byRef.get(ref)
  if (!node || depth > 8 || CONTENT_ROOTS.has(node.role) || node.subrole === "AXSecureTextField") return undefined
  const label = node.title?.trim() || node.value?.trim()
  if (label) return label
  for (const child of node.children ?? []) {
    const text = itemLabel(child, byRef, depth + 1)
    if (text) return text
  }
  return node.description?.trim() || undefined
}

/** Index each element by its containing item. A row, its name cell and text count as one item. */
export function listItems(nodes: AXNode[]): Map<string, AXNode> {
  const byRef = new Map(nodes.map((node) => [node.ref, node]))
  const parentOf = parents(nodes)
  const items = new Map<string, AXNode>()
  for (const node of nodes) {
    let item: AXNode | undefined
    let entry: AXNode | undefined = node
    for (let depth = 0; entry && depth < 40; depth++) {
      if (ITEM_LISTS.has(entry.role) || NAVIGATION_LISTS.has(entry.role)) {
        if (item && (ITEM_LISTS.has(entry.role) || entry.finderFileList)) items.set(node.ref, item)
        break
      }
      if (CONTENT_ROOTS.has(entry.role)) break
      if (ROW_ROLES.has(entry.role) || ROW_ROLES.has(entry.subrole ?? "") || entry.role === "AXImage") item = entry
      entry = byRef.get(parentOf.get(entry.ref) ?? "")
    }
  }
  return items
}

const hide = (value: string | undefined) => (value ? HIDDEN : value)

export function isContentRole(role: string): boolean {
  return CONTENT_ROOTS.has(role)
}

/** Parent of each ref, for ancestor checks. */
export function parents(nodes: AXNode[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const node of nodes) for (const child of node.children ?? []) map.set(child, node.ref)
  return map
}

/** True when the node or an ancestor holds people's writing. */
export function insideContent(ref: string, byRef: Map<string, AXNode>, parentOf: Map<string, string>): boolean {
  let current: string | undefined = ref
  for (let hops = 0; current && hops < 64; hops++) {
    const node = byRef.get(current)
    if (node && CONTENT_ROOTS.has(node.role)) return true
    current = parentOf.get(current)
  }
  return false
}

function nearestRow(ref: string, byRef: Map<string, AXNode>, parentOf: Map<string, string>): string | undefined {
  let current = parentOf.get(ref)
  for (let hops = 0; current && hops < 8; hops++) {
    const node = byRef.get(current)
    if (node && (ROW_ROLES.has(node.role) || ROW_ROLES.has(node.subrole ?? ""))) return current
    current = parentOf.get(current)
  }
  return undefined
}

/**
 * The tree the model sees. Keeps refs, roles, states and the app's own labels; replaces
 * people's text with [text]. Labels that name the task's target stay visible so the agent can
 * find it. Every kept string is capped and filtered for secrets.
 */
/** How much of people's text an observation may show.
 *  target (default): only items the user's request names (or the agent typed itself).
 *  frontmost: also text inside the frontmost window of the app being observed.
 *  Secrets and secure fields are always masked in both modes. Opt-in:
 *  COMPUTER_USE_PRIVATE_TEXT=frontmost. */
export type TextMode = "target" | "frontmost"
export function privateTextMode(setting = process.env.COMPUTER_USE_PRIVATE_TEXT): TextMode {
  return setting === "frontmost" ? "frontmost" : "target"
}

export interface SkeletonOptions {
  textMode?: TextMode
  /** Root ref of the focused window in this observation; frontmost mode is limited to it. */
  focusedRoot?: string
}

/** A one-line state summary: counts only, never text. Lets the agent verify that
 *  its own actions changed the screen (for example "4 list item(s)") without
 *  reading people's content. */
export function observationSummary(nodes: AXNode[], view: AXNode[]): string {
  const items = new Set([...listItems(nodes).values()].map((node) => node.ref)).size
  const controls = view.filter(
    (node) => node.role && !["AXGroup", "AXUnknown", "AXWindow", "AXApplication"].includes(node.role),
  ).length
  return `${items} list item(s), ${controls} element(s)`
}

export function skeletonNodes<T extends AXNode>(nodes: T[], scope: Scope, typed?: (text: string) => boolean, options: SkeletonOptions = {}): T[] {
  const byRef = new Map(nodes.map((node) => [node.ref, node as AXNode]))
  const parentOf = parents(nodes)
  const items = listItems(nodes)
  const rowLabelUsed = new Set<string>()
  const focusedRoot = options.focusedRoot
  // Relaxed only when the user opted in, and only inside the focused window (else nothing).
  const relaxed = (ref: string): boolean => {
    if (options.textMode !== "frontmost" || !focusedRoot) return false
    let current: string | undefined = ref
    for (let hops = 0; current && hops < 64; hops++) {
      if (current === focusedRoot) return true
      current = parentOf.get(current)
    }
    return false
  }
  // Children are listed before parents in the helper's output; walk in tree order for rows.
  const order = treeOrder(nodes)
  const out = new Map<string, T>()
  for (const node of order) {
    const copy = { ...node } as T
    const content = insideContent(node.ref, byRef, parentOf)
    const known = STRUCTURAL.has(node.role) || CONTENT_ROOTS.has(node.role)
    const item = items.get(node.ref)
    const label = item && itemLabel(item.ref, byRef)
    const secure = node.role === "AXSecureTextField" || node.subrole === "AXSecureTextField"
    const shown = relaxed(node.ref)
    if (content || !known) {
      copy.title = shown ? cap(node.title ?? "", 80) : hide(node.title)
      copy.description = shown ? cap(node.description ?? "", 80) : hide(node.description)
      copy.value = shown && !secure ? cap(node.value ?? "", 2000) : hide(node.value)
    } else {
      copy.title = node.title ? cap(node.title, 80) : node.title
      copy.description = node.description ? cap(node.description, 80) : node.description
      if (label && node.subrole !== "AXSecureTextField" && node.role === "AXTextField" && node.value?.trim() === label && namesTarget(label, scope)) {
        // Apps such as Finder expose the row's filename in a text field.
        copy.value = cap(label, 80)
      } else if (TYPED_VALUE.has(node.role) || node.subrole === "AXSecureTextField") {
        // Show back only the text the agent typed itself, so it can verify its input.
        // A secure field is never shown, and anything else people wrote stays hidden.
        const typedValue = node.value?.trim() && !secure && typed?.(node.value)
        copy.value = typedValue || (shown && !secure) ? cap(node.value ?? "", 80) : hide(node.value)
      } else if (STATE_VALUE.has(node.role)) {
        copy.value = node.value ? cap(node.value, 40) : node.value
      } else if (node.role === "AXStaticText") {
        const row = nearestRow(node.ref, byRef, parentOf)
        const first = row ? !rowLabelUsed.has(row) : true
        if (row && node.value) rowLabelUsed.add(row)
        const visible = first || shown || mentionsTarget(node.value, scope) || items.has(node.ref)
        copy.value = node.value && visible ? cap(node.value, 60) : hide(node.value)
      } else {
        copy.value = shown ? cap(node.value ?? "", 80) : hide(node.value)
      }
      if (item && !shown) {
        for (const key of ["title", "description", "value"] as const) {
          if (node[key]?.trim() !== label || !itemAllowed(label, scope, typed)) copy[key] = hide(node[key])
        }
      }
    }
    for (const key of ["title", "description", "value"] as const) if (copy[key] === undefined) delete copy[key]
    out.set(node.ref, copy)
  }
  return nodes.map((node) => out.get(node.ref) ?? node)
}

function treeOrder<T extends AXNode>(nodes: T[]): T[] {
  const byRef = new Map(nodes.map((node) => [node.ref, node]))
  const childRefs = new Set(nodes.flatMap((node) => node.children ?? []))
  const roots = nodes.filter((node) => !childRefs.has(node.ref))
  const ordered: T[] = []
  const seen = new Set<string>()
  const visit = (node: T) => {
    if (seen.has(node.ref)) return
    seen.add(node.ref)
    ordered.push(node)
    for (const child of node.children ?? []) {
      const next = byRef.get(child)
      if (next) visit(next)
    }
  }
  roots.forEach(visit)
  for (const node of nodes) if (!seen.has(node.ref)) visit(node)
  return ordered
}

// ---------------------------------------------------------------------------
// Target checks: reads and input go only to the item the task names
// ---------------------------------------------------------------------------

/** The named item is open: a selected row, the window, or a document starts with its name. */
export function targetOpen(nodes: AXNode[], scope: Scope): boolean {
  if (scope.targets.length === 0) return false
  const byRef = new Map(nodes.map((node) => [node.ref, node]))
  const items = listItems(nodes)
  return nodes.some((node) => {
    if (node.role === "AXWindow") return namesTarget(node.title, scope)
    const item = node.selected === true ? items.get(node.ref) : undefined
    return !!item && namesTarget(itemLabel(item.ref, byRef), scope)
  })
}

/** Bind an in-place edit to its own named window or selected item, never another window in the same app. */
export function editAnchor(nodes: AXNode[] | undefined, ref: string, scope: Scope) {
  if (!nodes || !scope.targets.length) return undefined
  const byRef = new Map(nodes.map((node) => [node.ref, node]))
  const node = byRef.get(ref)
  if (!node || !["AXTextArea", "AXTextField"].includes(node.role) || node.subrole === "AXSecureTextField") return undefined
  const parentOf = parents(nodes)
  function windowOf(child: AXNode) {
    let up: AXNode | undefined = child
    for (let depth = 0; up && depth < 40; depth++) {
      if (up.role === "AXWindow") return up
      up = byRef.get(parentOf.get(up.ref) ?? "")
    }
  }
  const window = windowOf(node)
  if (!window) return undefined
  if (window.title && namesTarget(window.title, scope)) return { windowRef: window.ref, name: window.title }
  // A list-backed editor such as Notes shows the document next to its selected row.
  if (node.role !== "AXTextArea") return undefined
  const selected = [...new Set(listItems(nodes).values())].filter((item) => item.selected === true && windowOf(item) === window)
  if (selected.length !== 1) return undefined
  const name = itemLabel(selected[0].ref, byRef)
  if (name && namesTarget(name, scope)) return { windowRef: window.ref, name, selectedRef: selected[0].ref }
}

/** May the model read this element's text? Only on a named item the task needs to read or change. */
export function readAllowed(nodes: AXNode[], ref: string, scope: Scope): { ok: true } | { ok: false; reason: string } {
  // Editing a named item needs its text too ("resize the black.svg file", "add items to the TODO").
  if (scope.kind !== "read" && scope.targets.length === 0) {
    return {
      ok: false,
      reason:
        "This task does not name an item to read or change, so text stays hidden. Work from refs, roles and control names. If the user wants something read or edited, they should name it in the request.",
    }
  }
  if (scope.targets.length === 0) {
    return {
      ok: false,
      reason:
        "The task does not name what to read, so nothing is read. Tell the user to name the note, document or file (for example in quotes).",
    }
  }
  const node = nodes.find((entry) => entry.ref === ref)
  if (!node) return { ok: false, reason: `Unknown ref ${ref} in this observation.` }
  if (node.subrole === "AXSecureTextField") return { ok: false, reason: "Password fields are never read." }
  const items = listItems(nodes)
  const byRef = new Map(nodes.map((entry) => [entry.ref, entry]))
  const parentOf = parents(nodes)
  const windowFor = (entry: AXNode): string | undefined => {
    for (let ancestor: AXNode | undefined = entry; ancestor; ancestor = byRef.get(parentOf.get(ancestor.ref) ?? "")) {
      if (ancestor.role === "AXWindow") return ancestor.ref
    }
    return undefined
  }
  const window = windowFor(node)
  const item = items.get(ref)
  if (item ? namesTarget(itemLabel(item.ref, byRef), scope) && ref === item.ref && item.selected === true
    : window && isContentRole(node.role) && targetOpen(nodes.filter((entry) => windowFor(entry) === window), scope)) {
    return { ok: true }
  }
  return {
    ok: false,
    reason: `Open ${scope.targets.map((target) => `"${target}"`).join(" or ")} first: text is read only from the item the task names.`,
  }
}

/** May input go here? Typing and editing content stay on the named item for open/read tasks. */
export function inputAllowed(nodes: AXNode[] | undefined, scope: Scope): { ok: true } | { ok: false; reason: string } {
  if ((scope.kind !== "open" && scope.kind !== "read") || scope.targets.length === 0 || !nodes) return { ok: true }
  if (targetOpen(nodes, scope)) return { ok: true }
  return {
    ok: false,
    reason: `The task names ${scope.targets.map((target) => `"${target}"`).join(" or ")}. Open it first (click its row or search for it); typing goes only to the item the task names.`,
  }
}

// ---------------------------------------------------------------------------
// Other observation results
// ---------------------------------------------------------------------------

/** OCR words are never returned: only where text is, so the agent can still aim. */
export function shieldOcr(result: { text?: string[]; [key: string]: unknown }) {
  const lines = result.text ?? []
  const boxes = (result.boxes as Array<{ text?: string }> | undefined)?.map((box) => ({ ...box, text: HIDDEN }))
  return { ...result, text: lines.map(() => HIDDEN), ...(boxes ? { boxes } : {}), lines: lines.length }
}

/** A match only echoes what the agent asked for; the rest of the line is hidden. */
export function shieldMatches<T extends { text?: string }>(matches: T[], query: string): T[] {
  return matches.map((match) => ({ ...match, text: query }))
}

export function shieldWindowTitle(title: string | undefined): string | undefined {
  return title ? cap(title, 80) : title
}

/** Results from the helper, as the model receives them (tools and batch steps). */
export function shieldResult(method: string, result: unknown, scope: Scope): unknown {
  if (!result || typeof result !== "object") return result
  const value = result as Record<string, unknown>
  switch (method) {
    case "get_app_state": {
      const { screenshot: _image, ...rest } = value
      return {
        ...rest,
        nodes: skeletonNodes((value.nodes as AXNode[]) ?? [], scope),
        ...(value.screenshot ? { screenshot: "[use computer_screenshot to see the screen]" } : {}),
      }
    }
    case "ocr":
      return shieldOcr(value as { text?: string[] })
    case "find_text":
      return { ...value, matches: shieldMatches((value.matches as Array<{ text?: string }>) ?? [], "") }
    case "element_at_point":
    case "focused_element": {
      const role = String(value.role ?? "")
      const typed = TYPED_VALUE.has(role) || CONTENT_ROOTS.has(role) || (value.ancestors as string[] | undefined)?.some((entry) => CONTENT_ROOTS.has(entry))
      return {
        ...value,
        title: typed ? hide(value.title as string) : shieldWindowTitle(value.title as string),
        description: typed ? hide(value.description as string) : shieldWindowTitle(value.description as string),
        value: STATE_VALUE.has(role) ? shieldWindowTitle(value.value as string) : hide(value.value as string),
      }
    }
    case "clipboard_read":
      return { length: value.length, text: hide(value.text as string) }
    case "list_windows":
      return {
        ...value,
        windows: ((value.windows as Array<Record<string, unknown>>) ?? []).map((window) => ({
          ...window,
          title: shieldWindowTitle(window.title as string),
        })),
      }
    case "element_text":
      return { ref: value.ref, text: HIDDEN }
    case "capture_display":
    case "capture_window":
    case "zoom":
    case "grid": {
      // Images reach the model only as image blocks from the tools, never inside JSON text.
      const { screenshot: _image, ...rest } = value
      return rest
    }
    default:
      return result
  }
}

/** Last line of defence on everything returned to the model: no secret leaves as text. */
export function shieldContent<T>(response: T): T {
  const blocks = (response as { content?: Array<{ type: string; text?: string }> })?.content
  if (!Array.isArray(blocks)) return response
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") block.text = maskSecrets(block.text)
  }
  return response
}
