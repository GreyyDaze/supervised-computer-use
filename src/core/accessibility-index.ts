/** Turns one accessibility tree into per-ref facts the safety checks need. */
import { itemLabel, listItems } from "./shield.ts"

export type AXNode = {
  ref?: string; role?: string; subrole?: string; title?: string; description?: string; value?: string
  enabled?: boolean; selected?: boolean; children?: string[]; finderFileList?: boolean; menubar?: boolean
}

/** Each ref's role and text (its own title/description/value, else the first text below it), its
 *  parents' roles (nearest first) and its flags: what the safety gate needs. */
export type RefInfo = {
  role?: string; subrole?: string; text?: string; itemName?: string; inSidebar?: boolean; ancestors?: string[]
  enabled?: boolean; selected?: boolean; inFinderFileList?: boolean
}

export function indexRefs(nodes: AXNode[]): Map<string, RefInfo> {
  const byRef = new Map(nodes.filter((node) => node.ref).map((node) => [node.ref as string, node]))
  const namedNodes = nodes.filter((node): node is AXNode & { ref: string; role: string } => !!node.ref && !!node.role)
  const items = listItems(namedNodes)
  const namedByRef = new Map(namedNodes.map((node) => [node.ref, node]))
  const itemNames = new Map(namedNodes.filter((node) => items.get(node.ref) === node)
    .map((node) => [node.ref, itemLabel(node.ref, namedByRef)]))
  const parent = new Map<string, AXNode>()
  for (const node of nodes) for (const child of node.children ?? []) parent.set(child, node)
  const ownText = (node: AXNode) => node.title || node.description || node.value || undefined
  const textOf = (node: AXNode, depth = 0): string | undefined => {
    const own = ownText(node)
    if (own || depth > 3) return own
    for (const child of node.children ?? []) {
      const found = byRef.get(child)
      const text = found && textOf(found, depth + 1)
      if (text) return text
    }
    return undefined
  }
  const ancestors = (ref: string) => {
    const path: AXNode[] = []
    for (let up = parent.get(ref); up && path.length < 40; up = up.ref ? parent.get(up.ref) : undefined) path.push(up)
    return path
  }
  return new Map([...byRef].map(([ref, node]) => {
    const path = ancestors(ref)
    return [ref, {
      role: node.role,
      subrole: node.subrole,
      text: textOf(node),
      itemName: itemNames.get(items.get(ref)?.ref ?? ""),
      inSidebar: path.some(({ role, finderFileList }) => role === "AXOutline" && !finderFileList),
      inFinderFileList: items.has(ref) && path.some(({ finderFileList }) => finderFileList),
      ancestors: path.map(({ role }) => role ?? "unknown"),
      ...(node.enabled === false ? { enabled: false } : {}),
      ...(node.selected ? { selected: true } : {}),
    }]
  }))
}
