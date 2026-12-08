// Session status from the thread's AG-UI state, as shadcn.io's Prompt Input, Model Selector and Context demos draw it:
// - each ACP select option (the model, its "thought_level" as the effort, the mode) is an outline Dropdown Menu in the
//   composer's toolbar: the model by its name alone, any other with its name in muted text before its value
//   ("Effort Medium"), as the demos' effort picker; the trigger's accessible name always says both;
// - an on/off option is a shadcn Switch;
// - which options sit in the row and which in Zed's "Agent Options" menu is Zed's split by ACP category;
// - the context is a ring on a Button (as before #197), a Popover (opening on hover or a tap) with a Progress bar and the counts ACP
//   gives (used of the window), and its cost when the harness reports one;
// - the plan: shadcn.io's Plan, an ACP plan's entries.
import { ChevronDownIcon, CircleCheckIcon, CircleDotIcon, CircleIcon, ListFilterIcon, RouteIcon } from "lucide-react"
import { type ReactNode, useState } from "react"
import { useAuiState } from "@assistant-ui/react"
import { type SessionConfigOption, useAgentState, useSetConfigOption } from "@harness-ui/react"
import { Markdown } from "@harness-ui/ui/components/assistant-ui/elements/markdown-text"
import { Button } from "@harness-ui/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@harness-ui/ui/components/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@harness-ui/ui/components/popover"
import { InputGroupButton } from "@harness-ui/ui/components/input-group"
import { Progress } from "@harness-ui/ui/components/progress"
import { Switch } from "@harness-ui/ui/components/switch"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@harness-ui/ui/components/trace"

type Select = Extract<SessionConfigOption, { type: "select" }>
type Toggle = Extract<SessionConfigOption, { type: "boolean" }>
type Choice = { value: string; name: string }
// A select's choices as ACP groups them (a group's name, or none).
const groups = (o: Select): { name?: string; options: Choice[] }[] =>
  o.options.some((c) => "group" in c)
    ? o.options.map((c) => ("group" in c ? { name: c.name, options: c.options } : { options: [c] }))
    : [{ options: o.options as Choice[] }]
const choices = (o: Select) => groups(o).flatMap((g) => g.options)

/** Called with an option's id and the value the person chose for it, after it is set: a host's to remember. */
export type OnOptionChange = (id: string, value: string | boolean) => void
// The setter the pickers below call for a person's choice.
function useChoose(onChange?: OnOptionChange) {
  const setOption = useSetConfigOption()
  return (id: string, value: string | boolean) => {
    setOption(id, value)
    onChange?.(id, value)
  }
}

// A select's choices as the radio groups of a DropdownMenu, one per ACP group, as the Model Selector demo lists a
// provider's models (model-selector default.tsx:105-123). `label` heads an ungrouped list.
function ChoiceGroups({ option, label, onChange }: { option: Select; label?: string; onChange?: OnOptionChange }) {
  const choose = useChoose(onChange)
  return (
    <DropdownMenuRadioGroup onValueChange={(value) => choose(option.id, String(value))} value={option.currentValue}>
      {groups(option).map((group, i) => (
        <DropdownMenuGroup key={group.name ?? i}>
          {i > 0 ? <DropdownMenuSeparator /> : null}
          {group.name || label ? <DropdownMenuLabel>{group.name ?? label}</DropdownMenuLabel> : null}
          {group.options.map((c) => (
            <DropdownMenuRadioItem closeOnClick key={c.value} value={c.value}>
              {c.name}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuGroup>
      ))}
    </DropdownMenuRadioGroup>
  )
}

const valueName = (o: Select) => choices(o).find((c) => c.value === o.currentValue)?.name ?? o.currentValue

/**
 * One ACP select option's picker: the Model Selector demo's DropdownMenu on an outline InputGroupButton
 * (model-selector default.tsx:90-159), a radio group per ACP group. `named` shows the option's name before its value,
 * as the demo's effort picker; by default every option but the model is named. It never truncates: short of room,
 * the row it sits in wraps.
 */
export function ConfigOptionPicker({
  option,
  named = option.category !== "model",
  onChange,
}: {
  option: Select
  named?: boolean
  onChange?: OnOptionChange
}) {
  const current = valueName(option)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<InputGroupButton aria-label={`${option.name}: ${current}`} className="shrink-0" size="sm" variant="outline" />}>
        {named ? <span className="text-muted-foreground">{option.name}</span> : null}
        {current}
        <ChevronDownIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-48">
        <ChoiceGroups label={named ? option.name : undefined} onChange={onChange} option={option} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** One ACP boolean option: a shadcn Switch labelled with the option's name, its description as the title. */
export function ConfigOptionSwitch({ option, onChange }: { option: Toggle; onChange?: OnOptionChange }) {
  const setOption = useChoose(onChange)
  return (
    <label className="text-muted-foreground flex shrink-0 items-center gap-1.5 px-2 text-sm" title={option.description ?? undefined}>
      <Switch checked={option.currentValue} onCheckedChange={(on) => setOption(option.id, on)} size="sm" />
      {option.name}
    </label>
  )
}

/**
 * Zed's "Agent Options" menu (agent_ui config_options.rs:356-453@b47d928): an icon button opening a menu headed
 * "Agent Options", each select a "Name: Value" submenu of its choices (ACP groups kept), each boolean a toggle item
 * checked at its end. `onChange` is told each choice made in it. `children` close the menu (the compact arrangement's context usage). Nothing when it has none.
 */
export function AgentOptionsMenu({
  options,
  children,
  onChange,
}: {
  options: SessionConfigOption[]
  children?: ReactNode
  onChange?: OnOptionChange
}) {
  const setOption = useChoose(onChange)
  if (!options.length && !children) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<InputGroupButton aria-label="Agent Options" className="shrink-0 text-muted-foreground" size="icon-sm" title="Agent Options" variant="ghost" />}
      >
        <ListFilterIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56" side="top">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Agent Options</DropdownMenuLabel>
          {options.map((o) =>
            o.type === "select" ? (
              <DropdownMenuSub key={o.id}>
                <DropdownMenuSubTrigger title={o.description ?? undefined}>
                  {o.name}: {valueName(o)}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-48">
                  <ChoiceGroups onChange={onChange} option={o} />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ) : (
              <DropdownMenuCheckboxItem
                checked={o.currentValue}
                key={o.id}
                onCheckedChange={(on) => setOption(o.id, on)}
                title={o.description ?? undefined}
              >
                {o.name}
              </DropdownMenuCheckboxItem>
            ),
          )}
        </DropdownMenuGroup>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// Zed's split (config_options.rs:38-84@b47d928), by ACP category, not by width: the first select with choices of each
// of "model", "thought_level" and "mode", and the first boolean of "speed", stay in the row; every other option with
// something to show goes into the Agent Options menu, in the agent's order. A select without choices is left out.
const ROW: Record<string, string[]> = { select: ["model", "thought_level", "mode"], boolean: ["speed"] }
function split(options: SessionConfigOption[]) {
  const row: SessionConfigOption[] = []
  const menu: SessionConfigOption[] = []
  for (const o of options) {
    if (o.type === "select" ? !choices(o).length : o.type !== "boolean") continue
    const kept = ROW[o.type]?.includes(o.category ?? "") && !row.some((r) => r.type === o.type && r.category === o.category)
    ;(kept ? row : menu).push(o)
  }
  return { row, menu }
}

// The row's options in the order the row shows them: the model, then the effort, as the Model Selector demo puts them
// (model-selector default.tsx:94, :130), then the mode; then a speed switch.
const ORDER = ["model", "thought_level", "mode"]
function rowParts(row: SessionConfigOption[]) {
  const selects = row.filter((o): o is Select => o.type === "select").sort((a, b) => ORDER.indexOf(a.category!) - ORDER.indexOf(b.category!))
  return { selects, toggles: row.filter((o): o is Toggle => o.type === "boolean") }
}

/**
 * The compact arrangement, for a narrow composer or a sidebar at any width: one Agent Options menu holding every
 * option (the row's first, in its order, then the rest) and, last, the context usage.
 */
export function ComposerStatusCompact() {
  const state = useAgentState()
  const { row, menu } = split(state?.configOptions ?? [])
  const { selects, toggles } = rowParts(row)
  const usage = state?.usage?.size ? state.usage : undefined
  return (
    <AgentOptionsMenu options={[...selects, ...toggles, ...menu]}>
      {usage ? (
        <>
          <DropdownMenuSeparator />
          <div className="flex flex-col gap-2 px-1.5 py-1">
            <ContextDetails usage={usage} />
          </div>
        </>
      ) : null}
    </AgentOptionsMenu>
  )
}

/**
 * Thread's `components.ComposerExtra` slot, the default arrangement of the parts above. Which options are pickers in
 * the row and which are in the Agent Options menu is Zed's split by ACP category (`split`). How it uses the width is
 * the user's own choice, not Zed's (Zed wraps the row: config_options.rs:457-460, thread_view.rs:5725-5760@b47d928),
 * decided by container queries on the composer's row (`@container/composer`, thread.aui.tsx):
 * - narrower than 31rem (496px), where Claude's model, effort and mode pickers (claude-34: 199 + 138 + 139px and
 *   their gaps, 484px) don't fit on one line: the compact arrangement, every option and the context in the menu, so
 *   the toolbar is one line: attach, the menu, voice, send;
 * - from 31rem: the menu (the rest) and the context usage on the buttons' line, the pickers on a line of their own
 *   above it;
 * - from 49rem (784px), where those pickers fit beside the buttons (about 280px more): all on one line.
 * Its parts are flex items of the composer's row (`contents`). A picker never truncates.
 */
export function ComposerStatus() {
  const { row, menu } = split(useAgentState()?.configOptions ?? [])
  const { selects, toggles } = rowParts(row)
  return (
    <>
      <div className="contents @min-[31rem]/composer:hidden">
        <ComposerStatusCompact />
      </div>
      <div className="hidden @min-[31rem]/composer:contents">
        <AgentOptionsMenu options={menu} />
        <ContextUsage />
        <div className="order-first flex basis-full flex-wrap items-center justify-end gap-1 @min-[49rem]/composer:order-none @min-[49rem]/composer:flex-1 @min-[49rem]/composer:basis-auto">
          {selects.map((option) => (
            <ConfigOptionPicker key={option.id} option={option} />
          ))}
          {toggles.map((option) => (
            <ConfigOptionSwitch key={option.id} option={option} />
          ))}
        </div>
      </div>
    </>
  )
}

// ACP's cost in the browser's currency format; a code that isn't ISO 4217 is shown as given.
function money(amount: number, currency: string) {
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount)
  } catch {
    return `${amount.toFixed(2)} ${currency}`
  }
}

// The Context demo's formatTokens.
const tokens = (value: number) => (value < 1000 ? String(value) : `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`)

// shadcn.io's Context (ui/context's demo): "N% context" on a Button, its card the used and whole window, a
// Progress bar, then the cost. ACP gives the used tokens and the window only (UsageUpdate), not the demo's split.
// Edited: a Popover that also opens on hover, not a Hover Card, as the Context page's FAQ says to when the breakdown
// matters on a phone (a Hover Card ignores a tap). Nothing until the harness reports a context window.
const RING = 2 * Math.PI * 7 // the ring's circumference
/**
 * The context used of the window, from the thread's state: a ring filled to the share used (as before #197), opening
 * onto `ContextDetails`. Until the harness reports a context window it draws nothing, or with `always` an empty ring.
 * A host places it where it wants.
 */
export function ContextUsage({ always = false }: { always?: boolean }) {
  const reported = useAgentState()?.usage
  const usage = reported?.size ? reported : undefined
  if (!usage && !always) return null
  const percent = usage ? Math.round((usage.used / usage.size) * 100) : 0
  return (
    <Popover>
      <PopoverTrigger
        closeDelay={100}
        delay={10}
        openOnHover
        render={<Button aria-label={`${percent}% context`} className="shrink-0" size="icon-sm" variant="ghost" />}
      >
        <svg aria-hidden="true" className="size-4 -rotate-90" fill="none" strokeWidth="2" viewBox="0 0 18 18">
          <circle className="stroke-border" cx="9" cy="9" r="7" />
          <circle
            className={percent > 90 ? "stroke-destructive" : "stroke-foreground"}
            cx="9"
            cy="9"
            r="7"
            strokeDasharray={RING}
            strokeDashoffset={RING * (1 - Math.min(percent, 100) / 100)}
            strokeLinecap="round"
          />
        </svg>
      </PopoverTrigger>
      <PopoverContent className="flex w-64 flex-col gap-3" side="top">
        {usage ? <ContextDetails usage={usage} /> : <span className="text-muted-foreground text-sm">No context usage reported yet.</span>}
      </PopoverContent>
    </Popover>
  )
}

type Usage = NonNullable<NonNullable<ReturnType<typeof useAgentState>>["usage"]>
// The context's card: "Context N%", the used and whole window, a Progress bar, then the cost. The popover's body, and
// the compact menu's last item.
export function ContextDetails({ usage }: { usage: Usage }) {
  const percent = Math.round((usage.used / usage.size) * 100)
  return (
    <>
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="font-medium">Context {percent}%</span>
        <span className="text-muted-foreground">
          {tokens(usage.used)} / {tokens(usage.size)}
        </span>
      </div>
      <Progress aria-label="Context used" value={percent} />
      {usage.cost ? (
        <div className="flex justify-between gap-3 text-sm">
          <span className="text-muted-foreground">Cost</span>
          <span>{money(usage.cost.amount, usage.cost.currency)}</span>
        </div>
      ) : null}
    </>
  )
}

// shadcn.io's Plan (ui/plan's demo): one Trace line, "Plan" and "N of M done", that opens onto a line per ACP plan
// entry: completed is checked, in_progress shimmers while the turn runs, pending waits dimmed; each says its state in
// words, since TraceIcon hides the icon. Open while the turn runs, as the demo's; the reader's own open or close wins.
// A plan the agent wrote as a document (ACP's markdown plan) opens onto its text.
function PlanStep({ status, running, children }: { status: string; running: boolean; children: ReactNode }) {
  const [Icon, said] =
    status === "completed" ? [CircleCheckIcon, "Done: "] : status === "in_progress" ? [CircleDotIcon, "In progress: "] : [CircleIcon, "Not started: "]
  return (
    <TraceLine status={status === "pending" ? "pending" : status === "in_progress" && running ? "running" : undefined}>
      <TraceIcon>
        <Icon aria-hidden="true" />
      </TraceIcon>
      <TraceTitle>
        <span className="sr-only">{said}</span>
        {children}
      </TraceTitle>
    </TraceLine>
  )
}

function PlanRow({ plan }: { plan: NonNullable<NonNullable<ReturnType<typeof useAgentState>>["plans"]>[string] }) {
  const [open, setOpen] = useState<boolean>()
  const running = useAuiState((s) => s.thread.isRunning)
  const entries = plan.type === "markdown" ? [] : plan.entries
  const done = entries.filter((e) => e.status === "completed").length
  const busy = running && (plan.type === "markdown" || done < entries.length)
  return (
    <Trace className="my-2">
      <TraceCollapsible onOpenChange={setOpen} open={open ?? busy}>
        <TraceCollapsibleTrigger>
          <TraceLine status={busy ? "running" : undefined}>
            <TraceIcon>
              <RouteIcon aria-hidden="true" />
            </TraceIcon>
            <TraceTitle>Plan</TraceTitle>
            {plan.type === "markdown" ? null : (
              <TraceDescription>
                {done} of {entries.length} done
              </TraceDescription>
            )}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          {plan.type === "markdown" ? (
            <Markdown text={plan.content} />
          ) : (
            <Trace>
              {entries.map((e, j) => (
                <PlanStep key={j} running={running} status={e.status}>
                  {e.content}
                </PlanStep>
              ))}
            </Trace>
          )}
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  )
}

/** The agent's current plans (ACP plan entries), shown under the latest message. */
export function AgentPlan() {
  return Object.entries(useAgentState()?.plans ?? {}).map(([key, plan]) => <PlanRow key={key} plan={plan} />)
}
