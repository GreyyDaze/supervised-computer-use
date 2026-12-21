/**
 * What the model may see. App content is visible so the agent can act and verify its own work;
 * secrets and password fields are masked before any text leaves the server.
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
  // Fenced code blocks are task data (for example a table to copy), not item names.
  const text = (task ?? "").replace(/```[\s\S]*?(?:```|$)/g, " ").trim()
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
// Skeleton: the accessibility tree as the model sees it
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
  menubar?: boolean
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
 * The tree the model sees. Keeps refs, roles, states, control names and content text; every
 * string is capped and filtered for secrets, and password fields stay hidden.
 */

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

export function skeletonNodes<T extends AXNode>(nodes: T[]): T[] {
  const byRef = new Map(nodes.map((node) => [node.ref, node as AXNode]))
  const parentOf = parents(nodes)
  const order = treeOrder(nodes)
  const out = new Map<string, T>()
  for (const node of order) {
    const copy = { ...node } as T
    const content = insideContent(node.ref, byRef, parentOf) || CONTENT_ROOTS.has(node.role)
    const secure = node.role === "AXSecureTextField" || node.subrole === "AXSecureTextField"
    copy.title = node.title ? cap(node.title, 200) : node.title
    copy.description = node.description ? cap(node.description, 200) : node.description
    if (secure) {
      copy.value = node.value !== undefined ? hide(node.value) : node.value
    } else if (content) {
      copy.value = node.value ? cap(node.value, 4000) : node.value
    } else if (STATE_VALUE.has(node.role)) {
      copy.value = node.value ? cap(node.value, 40) : node.value
    } else {
      copy.value = node.value ? cap(node.value, 200) : node.value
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

/** May the model read this element's text? Any non-secret element it can see. */
export function readAllowed(nodes: AXNode[], ref: string, _scope?: Scope): { ok: true } | { ok: false; reason: string } {
  const node = nodes.find((entry) => entry.ref === ref)
  if (!node) return { ok: false, reason: `Unknown ref ${ref} in this observation.` }
  if (node.role === "AXSecureTextField" || node.subrole === "AXSecureTextField") {
    return { ok: false, reason: "Password fields are never read." }
  }
  return { ok: true }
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
// Structural table checks
// ---------------------------------------------------------------------------

const TABLE_ROLES = new Set(["AXTable", "AXGrid"])
const TABLE_ROW_ROLES = new Set(["AXRow", "AXGridRow"])
const TABLE_CELL_ROLES = new Set(["AXCell", "AXGridCell"])

function descendantRefs(nodes: AXNode[], rootRef: string): string[] {
  const byRef = new Map(nodes.map((node) => [node.ref, node]))
  const out: string[] = []
  const seen = new Set<string>()
  const visit = (ref: string, depth: number) => {
    if (depth > 40 || seen.has(ref)) return
    seen.add(ref)
    for (const child of byRef.get(ref)?.children ?? []) {
      out.push(child)
      visit(child, depth + 1)
    }
  }
  visit(rootRef, 0)
  return out
}

/** Cell text: the node's own value/title/description and its descendants' text, de-duplicated. */
function nodeText(nodes: AXNode[], ref: string): string {
  const byRef = new Map(nodes.map((node) => [node.ref, node]))
  const pieces: string[] = []
  const visit = (current: string, depth: number) => {
    if (depth > 40) return
    const node = byRef.get(current)
    if (!node) return
    for (const child of node.children ?? []) visit(child, depth + 1)
    for (const raw of [node.value, node.title, node.description]) {
      const value = raw?.trim()
      if (value && !pieces.includes(value)) pieces.push(value)
    }
  }
  visit(ref, 0)
  return pieces.join(" ")
}

const COLUMN_ROLES = new Set(["AXColumn", "AXGridColumn"])

/** Candidate grids (rows of cell text) for every table/grid in the tree. AX exposes a table in
 *  different shapes: row-major, column-major (rows nested under AXColumn), duplicated rows and
 *  wrapped cells. Each shape is normalized here so verification has one canonical model. */
export function tableRows(nodes: AXNode[]): string[][][] {
  const byRef = new Map(nodes.map((node) => [node.ref, node]))
  const parentOf = parents(nodes)
  const nearest = (ref: string, roles: Set<string>): string | undefined => {
    for (let current = parentOf.get(ref); current; current = parentOf.get(current)) {
      if (roles.has(byRef.get(current)?.role ?? "")) return current
    }
    return undefined
  }
  const nearestTable = (ref: string) => nearest(ref, TABLE_ROLES)
  const nearestRow = (ref: string) => nearest(ref, TABLE_ROW_ROLES)
  const nearestColumn = (ref: string) => nearest(ref, COLUMN_ROLES)
  const tables: string[][][] = []
  for (const table of nodes) {
    if (!TABLE_ROLES.has(table.role)) continue
    const descendants = descendantRefs(nodes, table.ref)
    const rowRows: string[][] = []
    const columns = new Map<string, string[][]>()
    for (const ref of descendants) {
      const node = byRef.get(ref)
      if (!node || !TABLE_ROW_ROLES.has(node.role) || nearestTable(ref) !== table.ref) continue
      const rowDesc = descendantRefs(nodes, ref)
      const cells = rowDesc.filter((id) => TABLE_CELL_ROLES.has(byRef.get(id)?.role ?? "") && nearestRow(id) === ref)
      const hasText = (id: string) => {
        const entry = byRef.get(id)
        return !!(entry?.value?.trim() || entry?.title?.trim() || entry?.description?.trim())
      }
      const values = cells.length
        ? cells.map((cell) => nodeText(nodes, cell))
        : rowDesc.filter((id) => nearestRow(id) === ref && hasText(id)).map((id) => nodeText(nodes, id))
      if (!values.length) continue
      const column = nearestColumn(ref)
      if (column && nearestTable(column) === table.ref) {
        const list = columns.get(column) ?? []
        list.push(values)
        columns.set(column, list)
      } else {
        rowRows.push(values)
      }
    }
    if (rowRows.length) tables.push(rowRows)
    // Column-major representation: rows inside each AXColumn are that column's cells. Transpose
    // them into grid rows when every column has the same height.
    if (columns.size) {
      const lists = [...columns.values()]
      const height = Math.max(...lists.map((list) => list.length))
      if (height > 0 && lists.every((list) => list.length === height || list.length === 0)) {
        const grid: string[][] = []
        for (let row = 0; row < height; row++) {
          const cells = lists.map((list) => (list[row] ?? [""]).join(" "))
          grid.push(cells)
        }
        tables.push(grid)
      }
    }
  }
  return tables
}

function cleanCell(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

/** Exact match, or each expected cell repeated one or more times (an app exposing a cell both
 *  by row and by column). A wrong cell layout still fails. */
function rowMatches(actual: string[], wanted: string[]): boolean {
  if (actual.length === wanted.length && actual.every((cell, index) => cell === wanted[index])) return true
  let index = 0
  for (const value of wanted) {
    const start = index
    while (index < actual.length && actual[index] === value) index++
    if (index === start) return false
  }
  return index === actual.length
}

function rowsMatchFrom(actual: string[][], at: number, wanted: string[][], wantedAt: number): boolean {
  if (wantedAt === wanted.length) return at === actual.length
  const start = at
  while (at < actual.length && rowMatches(actual[at], wanted[wantedAt])) at++
  for (let end = at; end > start; end--) {
    if (rowsMatchFrom(actual, end, wanted, wantedAt + 1)) return true
  }
  return false
}

/** True when any table on the screen has the expected rows and cell text. Duplicate AX
 *  representations of the same cell/row and column-major layouts are tolerated, but wrong
 *  placement is not. */
export function tableMatches(nodes: AXNode[], expected: string[][]): boolean {
  const wanted = expected.map((cells) => cells.map(cleanCell))
  return tableRows(nodes).some((rows) =>
    rowsMatchFrom(rows.map((cells) => cells.map(cleanCell)), 0, wanted, 0),
  )
}

/** True when the tree contains any table/grid structure at all. Verification reports
 *  "unknown" when the requested structure cannot be read, never a false failure or pass. */
export function hasTableStructure(nodes: AXNode[]): boolean {
  return tableRows(nodes).length > 0
}

// ---------------------------------------------------------------------------
// Other observation results
// ---------------------------------------------------------------------------

/** OCR words are returned to the agent with secrets masked. */
export function shieldOcr(result: { text?: string[]; [key: string]: unknown }) {
  const lines = result.text ?? []
  const boxes = (result.boxes as Array<{ text?: string; [key: string]: unknown }> | undefined)?.map((box) => ({
    ...box, text: typeof box.text === "string" ? maskSecrets(box.text) : box.text,
  }))
  return { ...result, text: lines.map(maskSecrets), ...(boxes ? { boxes } : {}), lines: lines.length }
}

/** OCR matches keep their text (secrets masked) so the agent can verify the right target. */
export function shieldMatches<T extends { text?: string }>(matches: T[], _query?: string): T[] {
  return matches.map((match) => ({ ...match, text: match.text ? maskSecrets(match.text) : match.text }))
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
        nodes: skeletonNodes((value.nodes as AXNode[]) ?? []),
        ...(value.screenshot ? { screenshot: "[use computer_screenshot to see the screen]" } : {}),
      }
    }
    case "ocr":
      return shieldOcr(value as { text?: string[] })
    case "find_text":
      return { ...value, matches: shieldMatches((value.matches as Array<{ text?: string }>) ?? []) }
    case "element_at_point":
    case "focused_element": {
      const role = String(value.role ?? "")
      const secure = role === "AXSecureTextField" || value.subrole === "AXSecureTextField"
      const safe = (text: unknown) => typeof text === "string" ? maskSecrets(text.slice(0, 4000)) : text
      return {
        ...value,
        title: safe(value.title),
        description: safe(value.description),
        value: secure ? hide(value.value as string) : safe(value.value),
      }
    }
    case "clipboard_read":
      return { ...value, text: typeof value.text === "string" ? maskSecrets(value.text) : value.text }
    case "list_windows":
      return {
        ...value,
        windows: ((value.windows as Array<Record<string, unknown>>) ?? []).map((window) => ({
          ...window,
          title: shieldWindowTitle(window.title as string),
        })),
      }
    case "element_text":
      return { ...value, text: typeof value.text === "string" ? maskSecrets(value.text) : value.text }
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
