// AG-UI resumes a run with one response per open interrupt, all in one resume (RunAgentInput.resume; @ag-ui/client
// buildResumeArray). ACP asks each permission and each question on its own, so several are open together: those asked
// while a run waits come with the next run, naming calls of an earlier run. react-ag-ui binds an approval only to a call
// of the run it streams and leaves the rest to the interrupt hooks (useAgUiRuntime.approval.test.tsx: a gate naming a
// call from an earlier run "has no part to bind to … both interrupts stay on the bespoke hooks"). So every card (a call's
// approval, one on its own, a subagent's, a question, a host's own: useInterruptAnswers and useShowing) answers here:
// its answer is held, and once every open interrupt has one, they go back together.
// Once a send settles, what is open then decides: the batch still open was not resumed (react-ag-ui returns without
// resuming when the run is stopped or the thread switched while the last run ended, or rejects before the run starts),
// so its cards show again, and a rejection is said; else its answers are done and dropped. A tool call's last answer
// stays, so a No shows on the call until the agent reports its end.
// A host's own card answers here too (useInterruptAnswers, useShowing); one answering through assistant-ui's
// respondToApproval is outside this, and is also shown on its own here.
import { createContext, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useInterrupts, useSubmitInterruptResponses } from "@harness-ui/react"

type Entry = Parameters<ReturnType<typeof useSubmitInterruptResponses>>[0][number]
export type Answer = Entry extends infer E ? (E extends unknown ? Omit<E, "interruptId"> : never) : never
type Interrupt = ReturnType<typeof useInterrupts>[number]
// `decided`: each tool call's last approval answer (approved or not) and the interrupt that gave it.
type Held = { thread: string; answers: Readonly<Record<string, Answer>>; decided: ReadonlyMap<string, { approved: boolean; id: string }> }
type Settled = { batch: string; error?: unknown }

const Context = createContext<{
  answers: Readonly<Record<string, Answer>>
  answer: (id: string, answer: Answer, toolCallId?: string) => void
  decided: Held["decided"]
  showing: ReadonlyMap<string, number>
  show: (id: string) => () => void
} | null>(null)

const has = (o: object, id: string) => Object.hasOwn(o, id)
const fresh = (thread: string): Held => ({ thread, answers: {}, decided: new Map() })
const without = (answers: Held["answers"], ids: ReadonlySet<string>) => Object.fromEntries(Object.entries(answers).filter(([id]) => !ids.has(id)))
const NO_ANSWERS: Held["answers"] = {}
const NO_DECISIONS: Held["decided"] = new Map()

export function InterruptAnswersProvider({ threadId, onError, children }: { threadId: string; onError?: (e: Error) => void; children: ReactNode }) {
  const interrupts = useInterrupts()
  const submit = useSubmitInterruptResponses()
  const [held, setHeld] = useState<Held>(() => fresh(threadId))
  if (held.thread !== threadId) setHeld(fresh(threadId)) // a thread switch drops them (React: state from props)
  const batch = interrupts.map((i) => i.id).join("\n")
  const open = useMemo(() => new Set(batch ? batch.split("\n") : []), [batch])
  const answers = useMemo(
    () => (held.thread === threadId ? Object.fromEntries(Object.entries(held.answers).filter(([id]) => open.has(id))) : NO_ANSWERS),
    [held, open, threadId],
  )
  const latest = useRef({ submit, onError })
  useEffect(() => {
    latest.current = { submit, onError }
  })
  const sending = useRef("") // the batch whose answers are on their way: sent once
  const [settled, setSettled] = useState<Settled>()
  useEffect(() => {
    if (!open.size || batch === sending.current || [...open].some((id) => !has(answers, id))) return
    sending.current = batch
    const done = (error?: unknown) => {
      if (sending.current === batch) sending.current = ""
      setSettled({ batch, ...(error !== undefined && { error }) })
    }
    latest.current.submit([...open].map((id) => ({ ...answers[id], interruptId: id }) as Entry)).then(() => done(), done)
  }, [batch, open, answers])
  // A settled send, judged by what is open in this render (never a stale view of the store): React's state from state.
  const [failed, setFailed] = useState<{ error: unknown }>()
  if (settled) {
    const ids = new Set(settled.batch.split("\n"))
    const unresumed = settled.batch === batch
    setSettled(undefined)
    setHeld((h) => ({
      ...h,
      answers: without(h.answers, ids),
      // Not resumed: the No it would have sent is not one. Resumed: it stays until the call reports its end.
      decided: unresumed ? new Map([...h.decided].filter(([, d]) => !ids.has(d.id))) : h.decided,
    }))
    // A run that started and failed is react-ag-ui's to report (its onError); one that never started is said here.
    if (unresumed && settled.error !== undefined) setFailed({ error: settled.error })
  }
  useEffect(() => {
    if (!failed) return
    console.error("harness-ui: the answers could not be sent:", failed.error)
    latest.current.onError?.(failed.error instanceof Error ? failed.error : new Error(String(failed.error)))
  }, [failed])
  const answer = useCallback(
    (id: string, a: Answer, toolCallId?: string) =>
      setHeld((h) => {
        const mine = h.thread === threadId ? h : fresh(threadId)
        const decided = new Map(mine.decided)
        if (toolCallId && a.status === "resolved") decided.set(toolCallId, { approved: (a.payload as { approved?: unknown } | undefined)?.approved !== false, id })
        return { thread: threadId, answers: { ...without(mine.answers, new Set([...Object.keys(mine.answers)].filter((k) => !open.has(k)))), [id]: a }, decided }
      }),
    [threadId, open],
  )
  const [showing, setShowing] = useState<ReadonlyMap<string, number>>(new Map())
  const show = useCallback((id: string) => {
    const count = (by: number) =>
      setShowing((s) => {
        const next = new Map(s)
        const n = (next.get(id) ?? 0) + by
        if (n > 0) next.set(id, n)
        else next.delete(id)
        return next
      })
    count(1)
    return () => count(-1)
  }, [])
  const decided = held.thread === threadId ? held.decided : NO_DECISIONS
  const value = useMemo(() => ({ answers, answer, decided, showing, show }), [answers, answer, decided, showing, show])
  return <Context.Provider value={value}>{children}</Context.Provider>
}

function useAnswers() {
  const c = useContext(Context)
  if (!c) throw new Error("harness-ui: interrupt answers are used inside AgentProvider")
  return c
}

/** Holds an answer to an open interrupt until every open interrupt has one, then all go back in one resume. A tool
 *  call's approval names its call, so its answer shows on the call. */
export function useInterruptAnswers() {
  return useAnswers().answer
}

/** The open interrupts no answer is held for yet. */
export function useUnanswered(): Interrupt[] {
  const answers = useContext(Context)?.answers
  return useInterrupts().filter((i) => !answers || !has(answers, i.id))
}

/** The call's last approval answer here (true: allowed, false: denied), or undefined when none was given here. */
export function useDecision(toolCallId: string): boolean | undefined {
  return useContext(Context)?.decided.get(toolCallId)?.approved
}

/** A card shows this interrupt while it is mounted (before paint, so it is never shown twice). */
export function useShowing(id: string | undefined) {
  const show = useContext(Context)?.show
  useLayoutEffect(() => (id && show ? show(id) : undefined), [id, show])
}

/** The interrupts some mounted card shows. */
export function useShown(): ReadonlyMap<string, number> {
  return useAnswers().showing
}
