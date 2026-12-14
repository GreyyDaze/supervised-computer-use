/** The tree the agent works with, and the snapshots used to verify what changed. */

export interface TreeNode {
  ref: string
  role: string
  title?: string
  value?: string
  children?: string[]
  [key: string]: unknown
}

export interface Snapshot {
  /** Raw tree: stays in this process (gate, target checks). Never sent to the model. */
  nodes: TreeNode[]
  roots: string[]
  focusedRoot?: string
  text: string
  /** What the model saw: the skeleton. Diffs and text checks use this. */
  view: TreeNode[]
  viewText: string
}

export function snapshotKey(node: TreeNode): string {
  return `${node.role}|${node.title ?? ""}|${node.value ?? ""}`
}

export function diffSnapshots(before: Snapshot, after: Snapshot) {
  const beforeKeys = new Set(before.nodes.map(snapshotKey))
  const afterKeys = new Set(after.nodes.map(snapshotKey))
  return {
    added: after.nodes.filter((node) => !beforeKeys.has(snapshotKey(node))).map(snapshotKey),
    removed: before.nodes.filter((node) => !afterKeys.has(snapshotKey(node))).map(snapshotKey),
  }
}

export function formatTree(nodes: TreeNode[], roots: string[]): string {
  const byRef = new Map(nodes.map((node) => [node.ref, node]))
  const lines: string[] = []

  function walk(ref: string, depth: number, seen: Set<string>): void {
    if (seen.has(ref)) return
    seen.add(ref)
    const node = byRef.get(ref)
    if (!node) return
    const label = node.title || node.value || ""
    lines.push(`${"  ".repeat(depth)}${node.ref} [${node.role}] ${label}`.trimEnd())
    for (const child of node.children ?? []) walk(child, depth + 1, seen)
  }

  for (const root of roots) walk(root, 0, new Set())
  return lines.length ? lines.join("\n") : "(no accessibility elements found for this app)"
}
