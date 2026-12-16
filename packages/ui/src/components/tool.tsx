// A tool call as shadcn.io's Tool (ui/tool and its States demo): one Trace line per call, its icon and its state in
// words, since colour and shimmer are only visual. "Running …" shimmers; "Ran …" and "Failed to run …" (destructive)
// open onto what the call returned; "Denied …" is a plain line. A shell command is worded as the demo words it; any
// other call keeps the agent's own title, which already says what it does ("Read notes.md").
// The call's ACP view (its title, kind, status, content, raw output) comes with its result, in the AG-UI tool
// result's metadata (react-ag-ui: providerMetadata.agui.messageMetadata.acp; the bridge's internal/agui result);
// while it runs, in the bridge's acp:tool activity for it (useToolActivity).
import { type ThreadMessage, type ToolCallMessagePartProps, useAuiState } from "@assistant-ui/react"
import { createContext, useContext, useState } from "react"
import type { ToolCallContent } from "@harness-ui/react"
import {
  ArrowRightLeftIcon,
  BrainIcon,
  FileTextIcon,
  FilePenIcon,
  GlobeIcon,
  ListChecksIcon,
  SearchIcon,
  TerminalIcon,
  Trash2Icon,
  WrenchIcon,
} from "lucide-react"
import { diffLines } from "diff"
import { AcpContent } from "@harness-ui/ui/components/acp-content"
import { useDecision } from "@harness-ui/ui/components/interrupt-answers"
import { CodeDiff, type DiffLine } from "@harness-ui/ui/components/assistant-ui/elements/code-diff"
import { Markdown } from "@harness-ui/ui/components/assistant-ui/elements/markdown-text"
import { CodeBlock, CodeBlockContent, CodeBlockHeader, CodeBlockLine, CodeBlockTitle } from "@harness-ui/ui/components/shadcnio/code-block"
import { useHighlightedCode } from "@harness-ui/ui/hooks/use-highlighted-code"
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@harness-ui/ui/components/trace"
import { toolFailed } from "@harness-ui/ui/lib/tool-failed"

// ACP's tool kinds (schema ToolKind) and the icon each is drawn with.
const KIND_ICONS = {
  read: FileTextIcon,
  edit: FilePenIcon,
  delete: Trash2Icon,
  move: ArrowRightLeftIcon,
  search: SearchIcon,
  execute: TerminalIcon,
  think: BrainIcon,
  fetch: GlobeIcon,
  switch_mode: ListChecksIcon,
  other: WrenchIcon,
} as const

type Acp = { title?: string; kind?: keyof typeof KIND_ICONS; status?: string; content?: ToolCallContent[] | null; rawOutput?: unknown }
const acpOf = (part: { providerMetadata?: unknown }) =>
  (part.providerMetadata as { agui?: { messageMetadata?: { acp?: Acp } } } | undefined)?.agui?.messageMetadata?.acp

type Part = ToolCallMessagePartProps
type Diff = Extract<ToolCallContent, { type: "diff" }>
// An ACP diff (whole old and new text) as CodeDiff's lines.
export const diff = (d: Diff): DiffLine[] =>
  diffLines(d.oldText ?? "", d.newText).flatMap((part) =>
    part.value
      .replace(/\n$/, "")
      .split("\n")
      .map((text) => ({ kind: part.added ? "added" : part.removed ? "removed" : "context", text }) as DiffLine),
  )

// What the call does, in words: its ACP title, as Zed's tool call header shows it; the tool's name before ACP gives one.
const whatOf = (part: Part, acp: Acp | undefined) => acp?.title || part.toolName

// A title as one line: its first line, and "…" when it has more, as Zed's label_text cuts a title for its one-line
// header (acp_thread.rs). A shell call's title is its whole command (Claude's adapter: title = input.command), so a
// script's first line stands for it; the whole command is in the call's open panel (CommandBlock).
export const lineOf = (title: string) => {
  const cut = title.indexOf("\n")
  return cut < 0 ? title : `${title.slice(0, cut)}…`
}

// A command, whole, as Zed shows a terminal call's command above its output and in its permission prompt (its fenced
// block in the buffer font, soft-wrapped: render_collapsible_command), drawn as the output is: shadcn.io's Code Block,
// wrapped, scrolling past max-h-64 as the Terminal demo's output does. Edited: a word longer than the block is broken
// too (wrap-anywhere, where Code Block's break-word leaves a path or a pipeline's longest word scrolling sideways), as Zed
// soft-wraps the command rather than scroll it.
export function CommandBlock({ command }: { command: string }) {
  return (
    <CodeBlock size="sm">
      <CodeBlockContent className="max-h-64 data-wrap:wrap-anywhere" wrap>
        {command}
      </CodeBlockContent>
    </CodeBlock>
  )
}

// Whether a call's turn was stopped while the call ran (assistant-ui marks the run's message incomplete, cancelled,
// and react-ag-ui ignores the run's events after a Stop, so the call's own end may never arrive), as Zed marks a
// cancelled turn's open calls Canceled, "a display hint. The next reported status replaces it" (acp_thread.rs).
// Its turn: from its message to the thread's end, with no message of the user's after it. A resumed turn (after an
// approval) goes on in a later message, which is the one Stop marks. (#186's, for the terminal and the call's line.)
export function useTurnCancelled(toolCallId: string) {
  const scope = useContext(CallScope)
  return useAuiState((s) => {
    if (scope) return false // a subagent's call: its card says how the child ended
    const messages = s.thread.messages
    const i = messages.findIndex((m) => m.content.some((p) => p.type === "tool-call" && p.toolCallId === toolCallId))
    if (i < 0 || messages.slice(i + 1).some((m) => m.role === "user")) return false
    const last = messages.at(-1)
    return last?.role === "assistant" && last.status.type === "incomplete" && last.status.reason === "cancelled"
  })
}

// A command's display terminal (the bridge's acp:terminal activity, react-ag-ui's data part
// "agui-activity/acp:terminal"), found by its call's id, as acp-content.tsx's AcpTerminal finds the call: what the
// command printed, which an agent's result text may not carry (Pi's is "completed").
export type Terminal = { title?: string; output?: string; terminal_info?: { cwd?: string }; terminal_exit?: { exit_code?: number | null; signal?: string | null } }
// The messages a call's terminal and activities are looked up in: the thread's, or a subagent's (its card's).
export const CallScope = createContext<readonly ThreadMessage[] | null>(null)

function useTerminal(toolCallId: string) {
  const scope = useContext(CallScope)
  // The latest of its activities: a terminal is sent again as it changes (its start with no output, then its output
  // and exit), and react-ag-ui may put a later one in a later message. The data object itself: a stable selection.
  return useAuiState((s) => {
    let terminal: Terminal | undefined
    for (const m of scope ?? s.thread.messages)
      for (const p of m.content)
        if (p.type === "data" && p.name === "agui-activity/acp:terminal" && (p.data as { toolCallId?: string })?.toolCallId === toolCallId)
          terminal = p.data as Terminal
    return terminal
  })
}

// What a command printed, as shadcn.io's Code Block shows terminal output (its "ansi" mode: the escape codes as
// colours), with how it ended and where it ran in its header, as the TerminalBlock before it did: "exit 1",
// "killed by SIGTERM", the cwd.
// With `command`, the command line leads the header: a terminal whose call the thread doesn't show (acp-content.tsx).
export function TerminalOutput({ terminal, failed, command, className }: { terminal: Terminal; failed: boolean; command?: string; className?: string }) {
  const lines = useHighlightedCode((terminal.output ?? "").replace(/\n$/, ""), "ansi")
  const exit = terminal.terminal_exit
  const ended = exit?.signal ? `killed by ${exit.signal}` : exit?.exit_code != null ? `exit ${exit.exit_code}` : undefined
  const cwd = terminal.terminal_info?.cwd
  const where = [command, cwd].filter(Boolean).join(" · ")
  return (
    <CodeBlock className={className} size="sm" variant={failed ? "destructive" : "default"}>
      {ended || where ? (
        <CodeBlockHeader>
          {where ? <CodeBlockTitle className="font-mono font-normal">{where}</CodeBlockTitle> : null}
          {ended ? <span className="ms-auto shrink-0 text-xs">{ended}</span> : null}
        </CodeBlockHeader>
      ) : null}
      {terminal.output?.trim() ? (
        <CodeBlockContent className="max-h-64" wrap>
          {lines.map((line, i) => (
            <CodeBlockLine key={i}>{line}</CodeBlockLine>
          ))}
        </CodeBlockContent>
      ) : null}
    </CodeBlock>
  )
}

// A running call's ACP view (the bridge's acp:tool activity, react-ag-ui's data part "agui-activity/acp:tool"), found
// by its call's id as the terminal is: its content so far (a codemode script's progress, a diff, text), which only
// the result carries otherwise. The latest wins; read only while the call has no result, which supersedes it.
export function useToolActivity(toolCallId: string) {
  const scope = useContext(CallScope)
  return useAuiState((s) => {
    let acp: Acp | undefined
    for (const m of scope ?? s.thread.messages)
      for (const p of m.content)
        if (p.type === "data" && p.name === "agui-activity/acp:tool" && (p.data as { toolCallId?: string })?.toolCallId === toolCallId)
          acp = p.data as Acp
    return acp
  })
}

// A call's ACP content (ToolCallContent), each piece in order, as Zed shows a call's content: text as markdown (its
// code fences shadcn.io's Code Block), an image, link or resource as the thread shows one, an edit as its diff. A
// terminal is its command's output, which the line shows from the terminal itself.
export function CallContent({ content }: { content: ToolCallContent[] | null | undefined }) {
  return (content ?? []).map((c, i) => {
    if (c.type === "diff") {
      const lines = diff(c)
      return (
        <CodeDiff
          additions={lines.filter((l) => l.kind === "added").length}
          cycle={0}
          deletions={lines.filter((l) => l.kind === "removed").length}
          filename={c.path}
          key={i}
          lines={lines}
        />
      )
    }
    if (c.type !== "content") return null
    if (c.content.type === "text")
      return (
        <div className="bg-muted/40 max-h-96 overflow-y-auto rounded-lg border px-4 py-3" key={i}>
          <Markdown text={c.content.text} />
        </div>
      )
    return <AcpContent data={c.content} key={i} />
  })
}

// What the call returned, as its line opens onto it: what its command printed (so far, while it runs), else its ACP
// content, else its result's text; nothing, and the line doesn't open.
function output(part: Part, acp: Acp | undefined, terminal: Terminal | undefined, failed: boolean) {
  const exit = terminal?.terminal_exit
  // Its terminal once it printed something or ended with a code or a signal (a command waiting for approval has neither).
  if (terminal && (terminal.output?.trim() || exit?.exit_code != null || exit?.signal)) return <TerminalOutput failed={failed} terminal={terminal} />
  if ((acp?.content ?? []).some((c) => c.type !== "terminal"))
    return (
      <div className="flex flex-col gap-2">
        <CallContent content={acp?.content} />
      </div>
    )
  const text = typeof part.result === "string" ? part.result : part.result === undefined ? "" : JSON.stringify(part.result, null, 2)
  if (!text.trim()) return null
  return (
    <CodeBlock size="sm">
      <CodeBlockContent className="max-h-64" wrap>
        {text.replace(/\n$/, "")}
      </CodeBlockContent>
    </CodeBlock>
  )
}

// One call is one line through its life, as the Approval and States demos show it: Running, then Ran (or Failed, or
// Denied). While a command runs its line is open onto what it prints, as the Terminal demo streams output under its
// line; any other running call is the Tool demo's shimmering line, its content so far a click away (Claude sends a
// call's description as content while it waits). It folds when the call ends; the reader's own open or close wins.
// A call's ACP kind, from its result's ACP view; other when ACP gives none, as Zed's ToolKind default.
export const kindOf = (part: Pick<Part, "providerMetadata">): keyof typeof KIND_ICONS => acpOf(part)?.kind ?? "other"

// What a run of calls did, in shadcn.io's words, by count: commands as the Trace Turn demo's "Ran 2 commands, 1 failed"
// (ref trace/code/demos/turn.tsx:55), files read as its Sheet demo's "Explored 4 files" (sheet.tsx:34), pages fetched
// as Sources' "Used 3 sources"; any other kind as assistant-ui's ToolGroup, "N tool calls".
const DID: Partial<Record<keyof typeof KIND_ICONS, [string, string, string]>> = {
  read: ["explored", "file", "files"],
  execute: ["ran", "command", "commands"],
  fetch: ["used", "source", "sources"],
}
export function didOf(calls: Pick<Part, "providerMetadata" | "isError" | "result">[]) {
  const counts = new Map<string, number>()
  for (const c of calls) {
    const did = DID[kindOf(c)]
    const key = did ? `${did[0]}|${did[1]}|${did[2]}` : "|tool call|tool calls"
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const phrases = [...counts].map(([key, n]) => {
    const [verb, one, many] = key.split("|")
    return `${verb ? `${verb} ` : ""}${n} ${n === 1 ? one : many}`
  })
  const failed = calls.filter((c) => toolFailed(c as Part)).length
  const failedCommands = calls.filter((c) => toolFailed(c as Part) && kindOf(c) === "execute").length
  return { phrases, failed, failedCommands }
}

// What a running call is doing, as its line says it.
const runningTitle = (said: string, shell: boolean) => (shell ? `Running ${said}` : said)

/** The title of the call the thread runs now, as its line shows it (ToolLine); none between calls. For a host that
 *  shows the turn while its conversation is hidden (the orb). */
export function useRunningCall() {
  // In the last turn, not the last message: approved, a call runs on in the next run, whose answer is a later message.
  const call = useAuiState((s) => {
    if (!s.thread.isRunning) return undefined
    const turn = s.thread.messages.slice(s.thread.messages.findLastIndex((m) => m.role === "user") + 1)
    for (const m of turn.toReversed()) {
      const open = m.content.findLast((p) => p.type === "tool-call" && p.result === undefined)
      if (open) return open
    }
  }) as Part | undefined
  const acp = useToolActivity(call?.toolCallId ?? "")
  const terminal = useTerminal(call?.toolCallId ?? "")
  if (!call) return undefined
  return runningTitle(lineOf(acp?.title || terminal?.title || call.toolName), (acp?.kind ?? (terminal ? "execute" : undefined)) === "execute")
}

export function ToolLine(part: Part) {
  const [open, setOpen] = useState<boolean>()
  const activity = useToolActivity(part.toolCallId)
  const acp = acpOf(part) ?? (part.result === undefined ? activity : undefined)
  const terminal = useTerminal(part.toolCallId)
  const decision = useDecision(part.toolCallId) // the last answer given here, over react-ag-ui's record of an earlier one
  // Stopped: an open call (no result) in a stopped turn, as Zed marks a cancelled turn's open calls Canceled.
  const stopped = useTurnCancelled(part.toolCallId) && part.result === undefined && acp?.status !== "completed"
  // A call with a display terminal is a command (ACP's terminal content), titled as its terminal is (its call's ACP
  // title, which the bridge puts on the terminal), for a call whose own view hasn't come yet.
  const what = acp?.title || terminal?.title || whatOf(part, acp)
  const said = lineOf(what)
  const kind = acp?.kind ?? (terminal ? "execute" : kindOf(part))
  const Icon = KIND_ICONS[kind] ?? WrenchIcon
  const shell = kind === "execute"
  // Denied until the call's own end comes: Zed's rejected status is "replaced by the agent's reported" one
  // (acp_thread.rs), so a denied call's line ends as its result says, live as reopened.
  // Answered No (here, InterruptAnswers, else on a call react-ag-ui bound the approval to), until the call reports its end.
  const denied = (decision !== undefined ? !decision : part.approval?.approved === false) && part.result === undefined
  const running = !denied && !stopped && part.result === undefined && part.status?.type !== "incomplete"
  const failed = !denied && !running && (stopped || toolFailed(part))
  const title = denied
    ? shell
      ? `Denied ${said}`
      : `Denied: ${said}`
    : running
      ? runningTitle(said, shell)
      : failed
        ? shell
          ? `Failed to run ${said}`
          : `Failed: ${said}`
        : shell
          ? `Ran ${said}`
          : said
  const line = (
    <TraceLine status={running ? "running" : failed ? "error" : undefined}>
      <TraceIcon>
        <Icon aria-hidden="true" />
      </TraceIcon>
      <TraceTitle>{title}</TraceTitle>
    </TraceLine>
  )
  // A command opens onto itself, whole, then what it printed, as Zed's terminal card shows the command above its
  // output, also when it was denied.
  const printed = denied ? null : output(part, acp, terminal, failed)
  const returned = shell ? (
    <div className="flex flex-col gap-2">
      <CommandBlock command={what} />
      {printed}
    </div>
  ) : (
    printed
  )
  if (!returned) return line
  return (
    <TraceCollapsible onOpenChange={setOpen} open={open ?? (running && shell)}>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent>{returned}</TraceCollapsibleContent>
    </TraceCollapsible>
  )
}
