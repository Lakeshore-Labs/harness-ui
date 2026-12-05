// Subagents: ACP's child sessions as AG-UI's subagents (the bridge's SUBAGENT_STARTED / FINISHED / ERROR, a child's
// events and history messages carrying its subagentRunId, its acp:subagent activity). react-ag-ui nests a subagent
// only under the tool call that started it (run-aggregator.ts:1523-1545, "nowhere to hang"), and Claude's Agent names
// none: live it folds the child's parts into the parent's message, and on reload makes them messages of their own.
// So each child is drawn here, as Zed draws one (agent_ui conversation_view/subagent_card.rs@2664a0a: a card with the
// child's work and its status from ACP's state) in shadcn.io's Subagent pattern (ui/subagent, its Running and Default
// demos): one Trace line, "Running {title}" then "Ran {title}" (or failed, with its message), open while it runs onto
// the child's tool lines and text, drawn with the parent's own parts, and its approvals, answered there.
// Its parts are found in the parent's thread by the child's ids (tool calls, activities by toolCallId) and text, and
// grouped there into one card (MessagePrimitive.GroupedParts' groupBy), so they leave the parent's message.
// The child's messages come from the AG-UI client itself (agent.messages, which its reducer tags with subagentRunId)
// and from the thread's history (DurableHttpAgent.history), converted with react-ag-ui's fromAgUiMessages.
import { type ThreadMessage, type ToolCallMessagePartProps, useAuiState } from "@assistant-ui/react"
import { CircleCheckIcon, CircleXIcon, LoaderCircleIcon } from "lucide-react"
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react"
import { fromAgUiMessages, useAgentRuntime, useInterrupts } from "@harness-ui/react"
import { useUnanswered } from "@harness-ui/ui/components/interrupt-answers"
import { OpenApproval } from "@harness-ui/ui/components/approval"
import { Markdown } from "@harness-ui/ui/components/assistant-ui/elements/markdown-text"
import { CallScope, ToolLine } from "@harness-ui/ui/components/tool"
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "@harness-ui/ui/components/trace"

type Agent = ReturnType<typeof useAgentRuntime>["agent"]
type Msg = { id: string; role: string; subagentRunId?: string; content?: unknown; toolCalls?: { id: string }[]; toolCallId?: string; activityType?: string }
// ACP's subagent state as reported (subagent_update's state; the bridge's acp:subagent activity, and SUBAGENT_FINISHED
// / ERROR's metadata.acp).
type ReportedState = { state?: string; stopReason?: string; error?: unknown }
type Status = "running" | "completed" | "canceled" | "failed" | "idle" | "unknown"
type Meta = { title?: string; description?: string; reported?: ReportedState; error?: string }
/** One task given to a child: the parent's outgoing message to it (its id), and the child's work on it. */
export type SubagentTask = { id: string; child: string; title: string; description?: string; status: Status; error?: string; messages: ThreadMessage[] }

type Subagents = {
  tasks: Map<string, SubagentTask>
  /** The task card a part of the parent's thread belongs to (its id), if any. */
  childOf: (part: { type: string; toolCallId?: string; text?: string; data?: unknown }) => string | undefined
  /** The task an open interrupt is the child's for, if any (SUBAGENT_FINISHED's interruptIds, or its call). */
  taskOfInterrupt: (interrupt: { id: string; toolCallId?: string }) => string | undefined
  /** Each task card's message: the first in the thread that holds its work. */
  home: Map<string, string>
}
const SubagentsContext = createContext<Subagents>({ tasks: new Map(), childOf: () => undefined, taskOfInterrupt: () => undefined, home: new Map() })
export const useSubagents = () => useContext(SubagentsContext)

// The reported state as Zed's SubagentStatus::from_reported_state reads it: running or waiting on the user is Running;
// idle at end_turn Completed; cancelled Canceled; an error Failed, with its message; any other idle Idle; none Unknown.
const statusOf = (r: ReportedState | undefined): { status: Status; error?: string } => {
  if (!r?.state) return { status: "unknown" }
  if (r.state === "running" || r.state === "requires_action") return { status: "running" }
  if (r.stopReason === "cancelled") return { status: "canceled" }
  if (r.state === "error" || r.error !== undefined) return { status: "failed", ...(typeof r.error === "string" && { error: r.error }) }
  if (r.state === "idle" && r.stopReason === "end_turn") return { status: "completed" }
  return { status: "idle" }
}

// The acp:subagent activity (the bridge's, in the parent's scope): the child's title, description and state.
const metaOfActivity = (content: unknown): [string, Meta] | undefined => {
  const c = content as { sessionId?: string; title?: string; description?: string; state?: ReportedState } | undefined
  if (!c?.sessionId) return undefined
  return [c.sessionId, { ...(c.title && { title: c.title }), ...(c.description && { description: c.description }), ...(c.state && { reported: c.state }) }]
}

// A message between sessions (acp:session_message): the child's view of a task names the parent's message as its
// senderMessageId, and the parent's own view is that message (messageId), as Zed links them.
type SessionMessage = { messageId?: string; senderMessageId?: string; recipientSessionId?: string }
const sessionMessage = (m: Msg) => (m.role === "activity" && m.activityType === "acp:session_message" ? (m.content as SessionMessage) : undefined)

export function SubagentsProvider({ agent, threadId, children }: { agent: Agent; threadId: string | undefined; children: ReactNode }) {
  const [meta, setMeta] = useState<Map<string, Meta>>(new Map())
  const [messages, setMessages] = useState<Map<string, Msg>>(new Map())
  const [interruptChild, setInterruptChild] = useState<Map<string, string>>(new Map())
  // The order things arrived in: each child message's first sight and each state it reported, numbered from one count,
  // so a task can find the first outcome reported after it (Zed's subagent_outcome_after).
  const [seqOf, setSeqOf] = useState<Map<string, number>>(new Map())
  const [reports, setReports] = useState<{ child: string; seq: number; state: ReportedState }[]>([])
  const count = useRef(0)
  // A new thread starts with none (React's "adjusting state when a prop changes").
  const [shown, setShown] = useState(threadId)
  if (shown !== threadId) {
    setShown(threadId)
    setMeta(new Map())
    setMessages(new Map())
    setInterruptChild(new Map())
    setSeqOf(new Map())
    setReports([])
  }

  useEffect(() => {
    // Only a change to a child's messages updates them: the parent's tokens leave them, and what is built on them, alone.
    const seen = new Map<string, string>()
    const add = (list: readonly unknown[]) => {
      const changed = (list as readonly Msg[]).filter((m) => {
        if (!m.subagentRunId) return false
        const key = JSON.stringify(m)
        if (seen.get(m.id) === key) return false
        seen.set(m.id, key)
        return true
      })
      if (!changed.length) return
      const fresh = changed.filter((m) => !seenOnce.has(m.id))
      for (const m of fresh) seenOnce.add(m.id)
      if (fresh.length) setSeqOf((prev) => new Map([...prev, ...fresh.map((m) => [m.id, ++count.current] as const)]))
      setMessages((prev) => new Map([...prev, ...changed.map((m) => [m.id, m] as const)]))
    }
    const seenOnce = new Set<string>()
    const merge = (id: string, next: Meta) => {
      if (next.reported) {
        const seq = ++count.current
        setReports((prev) => [...prev, { child: id, seq, state: next.reported! }])
      }
      setMeta((prev) => new Map(prev).set(id, { ...prev.get(id), ...next }))
    }
    // The thread's history: its children's messages, and each child's acp:subagent activity.
    const fromHistory = () => {
      const history = agent.history
      if (!history || history.threadId !== threadId) return
      add(history.messages)
      for (const m of history.messages as Msg[])
        if (m.role === "activity" && m.activityType === "acp:subagent") {
          const entry = metaOfActivity(m.content)
          if (entry) merge(...entry)
        }
    }
    fromHistory()
    const unsubscribeHistory = agent.subscribeHistory(fromHistory)
    const { unsubscribe } = agent.subscribe({
      onEvent: ({ event }) => {
        const e = event as {
          type: string
          subagentRunId?: string
          name?: string
          description?: string
          outcome?: { type?: string; interruptIds?: string[] }
          message?: string
          metadata?: { acp?: ReportedState }
          activityType?: string
          content?: unknown
        }
        if (e.type === "SUBAGENT_STARTED" && e.subagentRunId)
          merge(e.subagentRunId, { ...(e.name && { title: e.name }), ...(e.description && { description: e.description }) })
        else if (e.type === "SUBAGENT_FINISHED" && e.subagentRunId) {
          // Its state as reported, when it carries one; a run that stops on the child's question names the interrupts.
          if (e.metadata?.acp) merge(e.subagentRunId, { reported: e.metadata.acp })
          const ids = e.outcome?.interruptIds ?? []
          if (ids.length) setInterruptChild((prev) => new Map([...prev, ...ids.map((i) => [i, e.subagentRunId!] as const)]))
        } else if (e.type === "SUBAGENT_ERROR" && e.subagentRunId)
          merge(e.subagentRunId, { reported: e.metadata?.acp ?? { state: "error", error: e.message }, ...(e.message && { error: e.message }) })
        else if (e.type === "ACTIVITY_SNAPSHOT" && e.activityType === "acp:subagent") {
          const entry = metaOfActivity(e.content)
          if (entry) merge(...entry)
        }
      },
      onMessagesChanged: ({ messages }) => add(messages),
    })
    return () => {
      unsubscribeHistory()
      unsubscribe()
    }
  }, [agent, threadId])

  const built = useMemo(() => {
    // Each child's messages in order, split into its tasks: from its view of a message from the parent to the next.
    const byChild = new Map<string, Msg[]>()
    for (const m of messages.values()) byChild.set(m.subagentRunId!, [...(byChild.get(m.subagentRunId!) ?? []), m])
    const tasks = new Map<string, SubagentTask>()
    const owner = new Map<string, string>() // a call's id, or a message's text, to its task
    const latest = new Map<string, string>() // each child's latest task
    for (const id of new Set([...meta.keys(), ...byChild.keys()])) {
      const info = meta.get(id) ?? {}
      const split: { id: string; start: number; list: Msg[] }[] = []
      for (const m of byChild.get(id) ?? []) {
        const incoming = sessionMessage(m)
        if (incoming && incoming.recipientSessionId === id) split.push({ id: incoming.senderMessageId ?? incoming.messageId ?? m.id, start: seqOf.get(m.id) ?? 0, list: [] })
        else (split.at(-1) ?? split[split.push({ id, start: 0, list: [] }) - 1]).list.push(m)
      }
      if (!split.length) split.push({ id, start: 0, list: [] })
      split.forEach((task, i) => {
        const last = i === split.length - 1
        // As Zed's card (subagent_card.rs:258-262@2664a0a): an earlier task's card shows the first outcome the child
        // reported after receiving it (an idle state); until there is one, the child's current state.
        const outcome = last
          ? undefined
          : reports.find((r) => r.child === id && r.seq > task.start && r.state.state !== "running" && r.state.state !== "requires_action")
        const state = statusOf(outcome?.state ?? info.reported)
        tasks.set(task.id, {
          id: task.id,
          child: id,
          title: info.title || info.description || "Subagent",
          ...(info.title && info.description && { description: info.description }),
          ...state,
          ...(last && info.error && { error: info.error }),
          messages: fromAgUiMessages(task.list) as ThreadMessage[],
        })
        if (last) latest.set(id, task.id)
        for (const m of task.list) {
          for (const call of m.toolCalls ?? []) owner.set(`call:${call.id}`, task.id)
          if (m.toolCallId) owner.set(`call:${m.toolCallId}`, task.id)
          const callOf = (m.content as { toolCallId?: unknown } | undefined)?.toolCallId
          if (m.role === "activity" && typeof callOf === "string") owner.set(`call:${callOf}`, task.id)
          if (m.role === "assistant" && typeof m.content === "string" && m.content.trim()) owner.set(`text:${m.content}`, task.id)
        }
      })
    }
    const childOf: Subagents["childOf"] = (part) => {
      if (part.type === "tool-call" && part.toolCallId) return owner.get(`call:${part.toolCallId}`)
      if (part.type === "data") {
        // A child's terminal or tool activity (by its call); its acp:subagent activity (its latest task); and the
        // parent's message to it (acp:session_message to the child), which its card stands in for, as Zed's card does
        // (subagent_card.rs: a card only for the Outgoing side). The child's reply to the parent stays the parent's; the
        // child's own view of it (on the child's session, the sender's side: it names the recipient's copy) is the child's,
        // as each session's view shows in its own thread, else the reply would show twice.
        const d = part.data as { toolCallId?: unknown; sessionId?: unknown; recipientSessionId?: unknown; messageId?: unknown; senderSessionId?: unknown; recipientMessageId?: unknown } | undefined
        if (typeof d?.toolCallId === "string") return owner.get(`call:${d.toolCallId}`)
        if (typeof d?.sessionId === "string") return latest.get(d.sessionId)
        if (typeof d?.recipientSessionId === "string" && typeof d.messageId === "string" && tasks.has(d.messageId)) return d.messageId
        if (typeof d?.senderSessionId === "string" && typeof d.recipientMessageId === "string" && latest.has(d.senderSessionId)) return latest.get(d.senderSessionId)
        return undefined
      }
      if (part.type === "text" && part.text) return owner.get(`text:${part.text}`)
      return undefined
    }
    const taskOfInterrupt: Subagents["taskOfInterrupt"] = (i) => {
      const child = interruptChild.get(i.id)
      return (i.toolCallId && owner.get(`call:${i.toolCallId}`)) || (child ? latest.get(child) : undefined)
    }
    return { tasks, childOf, taskOfInterrupt }
  }, [meta, messages, interruptChild, seqOf, reports])

  // Each card's message, found once for the thread (a string: a stable selection, as #190's).
  const homes = useAuiState((s) => {
    const seen = new Map<string, string>()
    for (const m of s.thread.messages)
      for (const p of m.content) {
        const task = built.childOf(p as Parameters<Subagents["childOf"]>[0])
        if (task && !seen.has(task)) seen.set(task, m.id)
      }
    return [...seen].map(([task, id]) => `${task} ${id}`).join("\n")
  })
  const value = useMemo<Subagents>(
    () => ({ ...built, home: new Map(homes ? homes.split("\n").map((l) => l.split(" ") as [string, string]) : []) }),
    [built, homes],
  )

  return <SubagentsContext.Provider value={value}>{children}</SubagentsContext.Provider>
}

// A child's approval, inside its card: the parent's Confirmation with the agent's options, its answer held with the
// others open until all go back together (InterruptAnswers), as every approval's.
// In place of its call's line, as the parent's ToolWithApproval, titled the same way: the call's ACP title (its
// acp:tool activity's, else the interrupt's message), "Run …?" when the activity says it is a command.
function ChildApproval({ interrupt }: { interrupt: ReturnType<typeof useInterrupts>[number] }) {
  return <OpenApproval fallback="Approval" interrupt={interrupt} />
}

// Each status in words, as the line reads: Running, then Ran, as shadcn.io's Subagent demo; Canceled and Failed as
// Zed names them; Idle; and no word for a state ACP hasn't reported.
const LABEL: Record<Status, (title: string) => string> = {
  running: (t) => `Running ${t}`,
  completed: (t) => `Ran ${t}`,
  canceled: (t) => `Canceled ${t}`,
  failed: (t) => `Failed: ${t}`,
  idle: (t) => `${t}, idle`,
  unknown: (t) => t,
}

/** One task's card (shadcn.io's Subagent): its line, then the child's work on it and its approvals. */
export function SubagentCard({ id }: { id: string }) {
  const { tasks, taskOfInterrupt, home } = useSubagents()
  const interrupts = useUnanswered()
  const [open, setOpen] = useState<boolean>()
  const task = tasks.get(id)
  // Its turn stopped while it ran (react-ag-ui leaves a stopped run's stream, so the child's own report may not come):
  // shown Canceled, as Zed marks a cancelled turn's open work, "a display hint. The next reported status replaces it"
  // (acp_thread.rs), the same as the parent's open calls (tool.tsx useTurnCancelled).
  const homeId = home.get(id)
  const stopped = useAuiState((s) => {
    const messages = s.thread.messages
    const i = messages.findIndex((m) => m.id === homeId)
    if (i < 0 || messages.slice(i + 1).some((m) => m.role === "user")) return false
    const last = messages.at(-1)
    return last?.role === "assistant" && last.status.type === "incomplete" && last.status.reason === "cancelled"
  })
  if (!task) return null
  const status: Status = stopped && task.status === "running" ? "canceled" : task.status
  const running = status === "running"
  const failed = status === "failed" || status === "canceled"
  // Its approvals; a question it asks is the thread's form (ElicitationPrompt).
  const asking = interrupts.filter((i) => i.reason === "tool_call" && taskOfInterrupt(i) === id)
  const parts = task.messages.flatMap((m) => (m.role === "assistant" ? m.content : []))
  return (
    <Trace className="my-2" data-slot="subagent">
      {/* Open while one of its approvals waits, folded or not: the approval is answered here. */}
      <TraceCollapsible onOpenChange={setOpen} open={asking.length > 0 || (open ?? running)}>
        <TraceCollapsibleTrigger>
          <TraceLine status={running ? "running" : failed ? "error" : undefined}>
            <TraceIcon>
              {running ? (
                <LoaderCircleIcon aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
              ) : failed ? (
                <CircleXIcon aria-hidden="true" />
              ) : (
                <CircleCheckIcon aria-hidden="true" />
              )}
            </TraceIcon>
            <TraceTitle>{LABEL[status](task.title)}</TraceTitle>
            {task.description ? (
              <TraceDescription>
                <span className="sr-only">, </span>
                {task.description}
              </TraceDescription>
            ) : null}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <CallScope.Provider value={task.messages}>
            <Trace>
              {parts.map((p, i) => {
                const asked = p.type === "tool-call" ? asking.find((x) => x.toolCallId === p.toolCallId) : undefined
                return asked ? (
                  <ChildApproval interrupt={asked} key={asked.id} />
                ) : p.type === "tool-call" ? (
                  <ToolLine
                    key={p.toolCallId}
                    {...(p as unknown as ToolCallMessagePartProps)}
                    status={p.result !== undefined ? { type: "complete" } : running ? { type: "running" } : { type: "incomplete", reason: "cancelled" }}
                  />
                ) : p.type === "text" && p.text.trim() ? (
                  <Markdown key={i} text={p.text} />
                ) : null
              })}
            </Trace>
          </CallScope.Provider>
          {task.error ? <p className="text-destructive text-sm">{task.error}</p> : null}
          {/* An approval whose call isn't among the child's parts yet. */}
          {asking
            .filter((i) => !parts.some((p) => p.type === "tool-call" && p.toolCallId === i.toolCallId))
            .map((i) => (
              <ChildApproval interrupt={i} key={i.id} />
            ))}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  )
}

/** A running task with nothing of its own in the thread yet, under the last message, as Zed shows a card at once. */
export function WaitingSubagents() {
  const { tasks, home } = useSubagents()
  return [...tasks.values()].filter((t) => t.status === "running" && !home.has(t.id)).map((t) => <SubagentCard id={t.id} key={t.id} />)
}
