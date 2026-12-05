// Tool calls in Thread's `components.ToolFallback` slot: a call an open approval names (AG-UI interrupt reason
// "tool_call", matched by its toolCallId) renders shadcn.io's Confirmation (ui/confirmation and ui/tool's Approval demo:
// an outline Item, its icon, title and description, Deny then Approve), with the edit it would make above it (CodeDiff);
// every other tool call is shadcn.io's Tool line (tool.tsx). A pending approval asks something of the reader rather than
// reporting work, so it sits outside the call's trace, and once answered the call's own line takes its place.
// The interrupt's metadata carries ACP's view of the call: the agent's own options (allow once, always allow, reject:
// metadata.acp.options) and what the call will do (metadata.acp.content, ACP's ToolCallContent), all of it shown above
// the question as Zed's permission card shows it: text as markdown (a plan to approve, say), an image, link or
// resource as the thread shows one, an edit as its diff. A terminal has printed nothing before the call is allowed.
// Every answer, the agent's option it picked included, is held until every open interrupt has one, then they go back
// together, as AG-UI resumes a run (InterruptAnswers).
// An approval that names no tool call (the bridge's for an app call the page is not shown until the agent makes it:
// react-ag-ui never runs a call an interrupt names) renders alone, under the last message (StandaloneApproval).
import { useEffect, useId, useRef, type ReactNode } from "react"
import { type ToolCallMessagePartComponent } from "@assistant-ui/react"
import { FilePenIcon, TerminalIcon } from "lucide-react"
import { type PermissionOption, type ToolCallContent, type useInterrupts } from "@harness-ui/react"
import { type Answer, useInterruptAnswers, useShowing, useShown, useUnanswered } from "@harness-ui/ui/components/interrupt-answers"
import { Button } from "@harness-ui/ui/components/button"
import { cn } from "@harness-ui/ui/lib/utils"
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from "@harness-ui/ui/components/item"
import { CallContent, CommandBlock, ToolLine, useToolActivity } from "@harness-ui/ui/components/tool"

type Interrupt = ReturnType<typeof useInterrupts>[number]

type Options = { once?: PermissionOption; always?: PermissionOption; deny?: PermissionOption }
export const options = (acp: { options?: PermissionOption[] } | undefined): Options => {
  const option = (...kinds: PermissionOption["kind"][]) => acp?.options?.find((o) => kinds.includes(o.kind))
  return { once: option("allow_once"), always: option("allow_always"), deny: option("reject_once", "reject_always") }
}

// shadcn.io's Confirmation: what the agent wants to do, then the answers, the one that does nothing first and the
// one that goes ahead last (Deny, Approve). Deny takes focus when the question appears, as the Approval demo's does:
// the answer that runs nothing, and only when focus is on the page. `also` is a third answer between them (the
// agent's "always allow").
export function Confirmation({
  icon,
  title,
  description,
  deny = "Deny",
  approve = "Approve",
  onDeny,
  onApprove,
  also,
  className,
}: {
  icon: ReactNode
  title: ReactNode
  description?: ReactNode
  deny?: string
  approve?: string
  // Unset when it can't be answered here.
  onDeny?: () => void
  onApprove?: () => void
  also?: { label: string; onClick?: () => void }
  className?: string
}) {
  const titleId = useId()
  const denyRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (document.activeElement === document.body) denyRef.current?.focus()
  }, [])
  return (
    <Item aria-labelledby={titleId} className={className} role="group" size="sm" variant="outline">
      <ItemMedia variant="icon">{icon}</ItemMedia>
      <ItemContent>
        <ItemTitle id={titleId}>{title}</ItemTitle>
        {description ? <ItemDescription>{description}</ItemDescription> : null}
      </ItemContent>
      {/* Edited: the answers wrap, and a long one (Claude's "Yes, and don't ask again for …") wraps its words, so all of
          them stay in the card at a narrow width; the demo's answers are short. */}
      <ItemActions className="max-w-full flex-wrap [&>button]:h-auto [&>button]:min-h-8 [&>button]:max-w-full [&>button]:py-1 [&>button]:text-left [&>button]:whitespace-normal">
        <Button disabled={!onDeny} onClick={onDeny} ref={denyRef} size="sm" variant="outline">
          {deny}
        </Button>
        {also ? (
          <Button disabled={!also.onClick} onClick={also.onClick} size="sm" variant="outline">
            {also.label}
          </Button>
        ) : null}
        <Button disabled={!onApprove} onClick={onApprove} size="sm">
          {approve}
        </Button>
      </ItemActions>
    </Item>
  )
}

// The agent's options as a Confirmation's answers, each by the agent's own name for it, as Zed's permission card labels
// its buttons (option.name); Deny and Approve, the Approval demo's, when the agent gave none.
export const answers = (opts: Options, answer?: (option: PermissionOption | undefined, approved: boolean) => void) => ({
  deny: opts.deny?.name ?? "Deny",
  approve: opts.once?.name ?? "Approve",
  onDeny: answer && (() => answer(opts.deny, false)),
  onApprove: answer && (() => answer(opts.once, true)),
  also: opts.always && { label: opts.always.name, onClick: answer && (() => answer(opts.always, true)) },
})

type Acp = { options?: PermissionOption[]; content?: ToolCallContent[] | null }

// One approval as every card asks it (a call's, one on its own, a subagent's): what the call would do (its ACP
// content: a diff, text) above shadcn.io's Confirmation. It's titled with the call's ACP title (its acp:tool activity's,
// else the interrupt's message, which the bridge sets to it), whole. A shell command's title is the whole command
// (Claude's adapter: title = input.command), so when the activity says the call is one (kind execute: the interrupt
// carries no kind) the command is shown whole above the question, as Zed's permission prompt for a terminal call shows
// it, wrapped, above the agent's options (render_collapsible_command, "Run Command"): one can't approve a command one
// can't read. The question is the Approval demo's "Run …?", in Zed's words.
export function ApprovalCard({
  toolCallId,
  message,
  fallback,
  acp,
  answer,
  className,
}: {
  toolCallId?: string
  /** The interrupt's own words: the title when the call has no ACP title, else under it when they say something else. */
  message?: string
  /** The title when ACP gives none (the tool's name). */
  fallback: string
  acp: Acp | undefined
  /** Unset when it can't be answered here. */
  answer?: (option: PermissionOption | undefined, approved: boolean) => void
  className?: string
}) {
  const activity = useToolActivity(toolCallId ?? "")
  const what = activity?.title || message || fallback
  const shell = activity?.kind === "execute"
  const edits = (acp?.content ?? []).some((c) => c.type === "diff")
  return (
    <div className={cn("text-foreground flex flex-col gap-2", className)}>
      {shell ? <CommandBlock command={what} /> : null}
      <CallContent content={acp?.content} />
      <Confirmation
        {...answers(options(acp), answer)}
        description={message && message !== what ? message : undefined}
        icon={edits ? <FilePenIcon aria-hidden="true" /> : <TerminalIcon aria-hidden="true" />}
        title={shell ? "Run command?" : <span className="wrap-break-word">{what}</span>}
      />
    </div>
  )
}

// The approval a call's card shows: the first open one naming the call that no answer is held for. Matched by the
// interrupt's toolCallId, not by react-ag-ui's binding, which covers only the calls of the run it streams: an approval
// asked while a run waited comes with the next run. A subagent's calls are drawn by its card (subagents.tsx), never here.
export function useCallApproval(toolCallId: string) {
  return useUnanswered().find((i) => i.reason === "tool_call" && i.toolCallId === toolCallId)
}

// An approval's answer: the agent's option it picked (ACP's optionId), held with the others open (InterruptAnswers).
export const resolve = (o: PermissionOption | undefined, approved: boolean): Answer => ({
  status: "resolved",
  payload: { approved, ...(o && { optionId: o.optionId }) },
})

// One open approval as a card, answered through InterruptAnswers. Drawn in place (on its call, in a subagent's card),
// it tells StandaloneApproval it is shown; StandaloneApproval's own cards don't.
export function OpenApproval({ interrupt, fallback, className, standalone }: { interrupt: Interrupt; fallback: string; className?: string; standalone?: boolean }) {
  const answer = useInterruptAnswers()
  useShowing(standalone ? undefined : interrupt.id)
  return (
    <ApprovalCard
      acp={interrupt.metadata?.acp as Acp | undefined}
      answer={(o, approved) => answer(interrupt.id, resolve(o, approved), interrupt.toolCallId)}
      className={className}
      fallback={fallback}
      message={interrupt.message}
      toolCallId={interrupt.toolCallId}
    />
  )
}

export const ToolWithApproval: ToolCallMessagePartComponent = (props) => {
  const interrupt = useCallApproval(props.toolCallId)
  if (!interrupt) return <ToolLine {...props} />
  return <OpenApproval className="my-2" fallback={props.toolName} interrupt={interrupt} key={interrupt.id} />
}

// The approvals (reason "tool_call") no mounted card shows: one that names no tool call, one whose call is drawn
// otherwise (a tool UI of its own, an MCP app's slot), a subagent's whose card isn't shown, or a second one for a call
// whose card shows another (a harness asks for each nested call of one tool call; #190).
export function StandaloneApproval() {
  const shown = useShown()
  return (
    <>
      {useUnanswered()
        .filter((i) => i.reason === "tool_call" && !shown.has(i.id))
        .map((i) => (
          <OpenApproval className="mt-3" fallback="Approval" interrupt={i} key={i.id} standalone />
        ))}
    </>
  )
}
