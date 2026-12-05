// Thread's `components.FileChanges` slot: under an answer, the files its tool calls changed, with
// their lines added and removed, as assistant-ui's FileTree. A changed file is a diff in the ACP
// content (metadata.acp.content) of a call the harness marked as an edit (metadata.acp.kind) that
// did not fail; its lines are counted as the approval's diff counts them. A file changed several
// times shows once, its counts summed. Shown once the answer stops running, so the tree does not
// grow and reorder while the agent works (each edit already shows as it happens).
import { useAuiState } from "@assistant-ui/react"
import type { ToolCallContent } from "@harness-ui/react"
import { diff } from "@harness-ui/ui/components/tool"
import { FileTree, type FileTreeNode } from "@harness-ui/ui/components/assistant-ui/elements/file-tree"
import { toolFailed } from "@harness-ui/ui/lib/tool-failed"

type Acp = { kind?: string; content?: ToolCallContent[] | null }

export function FileChanges() {
  const content = useAuiState((s) => s.message.content)
  const running = useAuiState((s) => s.message.status?.type === "running" || s.message.status?.type === "requires-action")
  if (running) return null

  const files = new Map<string, { additions: number; deletions: number }>()
  for (const part of content) {
    if (part.type !== "tool-call" || toolFailed(part)) continue
    const acp = (part.providerMetadata as { agui?: { messageMetadata?: { acp?: Acp } } } | undefined)?.agui?.messageMetadata?.acp
    if (acp?.kind !== "edit") continue
    for (const c of acp.content ?? []) {
      if (c.type !== "diff") continue
      const lines = diff(c)
      const f = files.get(c.path) ?? { additions: 0, deletions: 0 }
      f.additions += lines.filter((l) => l.kind === "added").length
      f.deletions += lines.filter((l) => l.kind === "removed").length
      files.set(c.path, f)
    }
  }
  if (files.size === 0) return null

  // The element's docs' buildFileTree: a folder header, then its files; sorted, so each folder's
  // files are together under one header.
  const nodes: FileTreeNode[] = []
  const seenDirs = new Set<string>()
  for (const [path, f] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    const slash = path.lastIndexOf("/")
    const dir = slash === -1 ? "" : path.slice(0, slash)
    if (dir && !seenDirs.has(dir)) {
      seenDirs.add(dir)
      nodes.push({ path: dir, name: dir, depth: 0, kind: "folder" })
    }
    nodes.push({ path, name: path.slice(slash + 1), depth: dir ? 1 : 0, kind: "file", ...f })
  }
  const totals = [...files.values()]
  return (
    <FileTree
      className="my-2"
      nodes={nodes}
      totalAdditions={totals.reduce((n, f) => n + f.additions, 0)}
      totalDeletions={totals.reduce((n, f) => n + f.deletions, 0)}
      visibleCount={nodes.length}
    />
  )
}
