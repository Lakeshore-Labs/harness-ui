// ACP data that AG-UI has no event for arrives as AG-UI activities whose content is the ACP object
// as is: "acp:content" (an image, audio, a link or a resource in the agent's message),
// "acp:notice", "acp:compaction", and "acp:terminal" (a command's output as it runs: the display
// terminal extension the harnesses share). react-ag-ui makes each a data part "agui-activity/<type>".
// Each renders with a registry element: the kit's Image and File, LinkPreview, shadcn's Alert, and
// for a terminal with no call shadcn.io's Code Block (a call's terminal is its Tool line's to show).
// The compaction is a line across the transcript (shadcn.io's Marker); a Collapsible holds its summary.
import { makeAssistantDataUI, useAuiState } from "@assistant-ui/react"
import type { CompactionStatus, ContentBlock, Notice } from "@harness-ui/react"
import { Alert, AlertDescription, AlertTitle } from "@harness-ui/ui/components/alert"
import { File, FileIconDisplay, FileName, FileRoot } from "@harness-ui/ui/components/assistant-ui/elements/file"
import { Image } from "@harness-ui/ui/components/assistant-ui/elements/image"
import { LinkPreview } from "@harness-ui/ui/components/assistant-ui/elements/link-preview"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@harness-ui/ui/components/collapsible"
import { Marker, MarkerContent, MarkerIcon } from "@harness-ui/ui/components/shadcnio/marker"
import { Spinner } from "@harness-ui/ui/components/spinner"
import { Markdown } from "@harness-ui/ui/components/assistant-ui/elements/markdown-text"
import { TerminalOutput } from "@harness-ui/ui/components/tool"

const complete = { type: "complete" } as const

export function AcpContent({ data: b }: { data: ContentBlock }) {
  switch (b.type) {
    case "image":
      return <Image filename={b.uri ?? undefined} image={`data:${b.mimeType};base64,${b.data}`} status={complete} type="image" />
    case "audio":
      return <File data={b.data} mimeType={b.mimeType} status={complete} type="file" />
    case "resource_link": // a web page as a preview, anything else (a file in the workspace) as a file
      return /^https?:/.test(b.uri) ? (
        <LinkPreview description={b.description ?? undefined} href={b.uri} layout="compact" title={b.title ?? b.name} />
      ) : (
        <FileRoot>
          <FileIconDisplay mimeType={b.mimeType ?? "application/octet-stream"} />
          <FileName>{b.title ?? b.name}</FileName>
        </FileRoot>
      )
    case "resource": {
      const r = b.resource
      const data = "blob" in r ? r.blob : btoa(Array.from(new TextEncoder().encode(r.text), (b) => String.fromCharCode(b)).join(""))
      return <File data={data} filename={r.uri} mimeType={r.mimeType ?? "text/plain"} status={complete} type="file" />
    }
  }
  return null
}

// An ACP notice: for the user now, not part of the history.
function AcpNotice({ data: n }: { data: Notice }) {
  return (
    <Alert className="my-2" variant={n.severity === "error" ? "destructive" : "default"}>
      <AlertTitle>{n.title}</AlertTitle>
      {n.description ? <AlertDescription>{n.description}</AlertDescription> : null}
    </Alert>
  )
}

type Compaction = { status: CompactionStatus; summary?: ContentBlock[]; error?: string }

// An ACP context compaction: the earlier conversation was summarized.
const COMPACTION_LABELS: Record<string, string> = {
  in_progress: "Compacting Context…",
  completed: "Context Compacted",
  failed: "Compaction Failed",
  cancelled: "Compaction Canceled",
}

function AcpCompaction({ data: c }: { data: Compaction }) {
  // Its header as Zed's compaction entry words it (agent_ui thread_view.rs:5201@2664a0a), and what opens under it: a
  // failure's error as given, as markdown (:5236-5246), else the summary.
  const label = COMPACTION_LABELS[c.status] ?? c.status
  const summary = c.error ?? (c.summary ?? []).map((b) => (b.type === "text" ? b.text : "")).join("")
  // While it runs, a spinner and role status, as Marker's Status demo: the same marker stays and its words change.
  const note = (
    <>
      {c.status === "in_progress" ? (
        <MarkerIcon>
          <Spinner />
        </MarkerIcon>
      ) : null}
      <MarkerContent>
        {label}
      </MarkerContent>
    </>
  )
  // A line across the transcript; with a summary, the line opens it.
  if (!summary)
    return (
      <Marker className="my-2" role="status" variant="separator">
        {note}
      </Marker>
    )
  return (
    <Collapsible className="my-2">
      <Marker render={<CollapsibleTrigger />} variant="separator">
        {note}
      </Marker>
      <CollapsibleContent className="text-muted-foreground mt-2 text-sm">
        <Markdown text={summary} />
      </CollapsibleContent>
    </Collapsible>
  )
}

// The bridge's acp:terminal: the extension's own objects, and the output so far.
type Terminal = {
  toolCallId: string
  title?: string // its call's ACP title: what the call does, the command line for a shell
  terminal_info?: { terminal_id: string; cwd?: string }
  output: string
  terminal_exit?: { exit_code?: number | null; signal?: string | null }
}

// A command's display terminal that names no call the thread shows (its call's Tool line shows the rest, tool.tsx):
// the same block as a call's line opens onto (TerminalOutput), its command line leading the header.
function AcpTerminal({ data: t }: { data: Terminal }) {
  const hasCall = useAuiState((s) => s.thread.messages.some((m) => m.content.some((p) => p.type === "tool-call" && p.toolCallId === t.toolCallId)))
  const exit = t.terminal_exit
  if (hasCall || (t.output === "" && (!exit || (exit.exit_code == null && !exit.signal)))) return null
  return <TerminalOutput className="my-2" command={t.title} failed={Boolean(exit?.signal) || (exit?.exit_code ?? 0) !== 0} terminal={t} />
}

type SessionMessage = { messageId?: string; senderSessionId?: string; recipientSessionId?: string; content?: ContentBlock[] }

// A message between sessions (the bridge's acp:session_message): in the parent, a subagent's reply, drawn as Zed draws
// it, a message row of its content blocks (text as markdown, the rest as the thread shows them). The parent's message
// to a subagent is that subagent's card instead (subagents.tsx groups it there).
function AcpSessionMessage({ data: m }: { data: SessionMessage }) {
  const blocks = m.content ?? []
  if (!blocks.length) return null
  return (
    <div className="flex flex-col gap-2" data-slot="session-message">
      {blocks.map((b, i) => (b.type === "text" ? <Markdown key={i} text={b.text} /> : <AcpContent data={b} key={i} />))}
    </div>
  )
}

/** Mount inside the runtime provider to render the ACP activities ("acp:content", "acp:notice",
 *  "acp:compaction", "acp:terminal", "acp:session_message"). */
export function AcpActivities() {
  return (
    <>
      <AcpContentUI />
      <AcpNoticeUI />
      <AcpCompactionUI />
      <AcpTerminalUI />
      <AcpSessionMessageUI />
    </>
  )
}
const AcpContentUI = makeAssistantDataUI<ContentBlock>({ name: "agui-activity/acp:content", render: AcpContent })
const AcpNoticeUI = makeAssistantDataUI<Notice>({ name: "agui-activity/acp:notice", render: AcpNotice })
const AcpCompactionUI = makeAssistantDataUI<Compaction>({ name: "agui-activity/acp:compaction", render: AcpCompaction })
const AcpTerminalUI = makeAssistantDataUI<Terminal>({ name: "agui-activity/acp:terminal", render: AcpTerminal })
const AcpSessionMessageUI = makeAssistantDataUI<SessionMessage>({ name: "agui-activity/acp:session_message", render: AcpSessionMessage })
