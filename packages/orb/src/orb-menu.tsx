// The orb's one menu, in its prompt: the voice call, the agent's options, the host's own rows and the context used.
// Its button is the context ring, so what used three buttons in the prompt takes one.
import { useState, type CSSProperties, type ReactNode } from "react"
import {
  AudioLines,
  Check,
  ChevronDown,
  FilePen,
  Hand,
  ListChecks,
  Mic,
  MicOff,
  PhoneOff,
  ShieldOff,
  type LucideIcon,
} from "lucide-react"
import {
  useAgentState,
  useSetConfigOption,
  type SessionConfigOption,
} from "@harness-ui/react"
import { ContextDetails } from "@harness-ui/ui/components/agent-status"
import {
  MicSelector,
  MicSelectorContent,
  MicSelectorEmpty,
  MicSelectorInput,
  MicSelectorList,
  MicSelectorTrigger,
} from "@harness-ui/ui/components/mic-selector"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@harness-ui/ui/components/popover"
import { Switch } from "@harness-ui/ui/components/switch"
import { voiceStore } from "@harness-ui/voice"
import type { OrbCall } from "./orb"

type Select = Extract<SessionConfigOption, { type: "select" }>
type Usage = NonNullable<NonNullable<ReturnType<typeof useAgentState>>["usage"]>

/** The options the menu shows, how one is set, and the context used. */
export type MenuOptions = {
  shown: SessionConfigOption[]
  setOption: ReturnType<typeof useSetConfigOption>
  usage?: Usage
}

// An option's choices, its groups' flattened.
const choicesOf = (o: SessionConfigOption) =>
  o.type === "select"
    ? o.options.flatMap((c) => ("group" in c ? c.options : [c]))
    : []

/** The agent's own options, as it offers them. */
function useAgentOptions(): MenuOptions {
  const state = useAgentState()
  const setOption = useSetConfigOption()
  return {
    shown: state?.configOptions ?? [],
    setOption,
    usage: state?.usage?.size ? state.usage : undefined,
  }
}
// The ring's circumference, r = 9.
const RING = 2 * Math.PI * 9

/** Whether this chat's call is on, connected, and the agent speaking in it. */
const callOf = (call?: OrbCall) => ({
  on: call?.status === "connected" || call?.status === "connecting",
  connected: call?.status === "connected",
  speaking: call?.state === "speaking",
})

/** side: where the menu opens, away from the screen's edge the orb is near. */
export function OrbMenu({
  name,
  side,
  container,
  options,
  call,
  children,
}: {
  name: string
  side: "top" | "bottom"
  container?: HTMLElement
  options?: MenuOptions
  /** The chat's voice call; none, no call is offered. */
  call?: OrbCall
  children?: ReactNode
}) {
  const own = useAgentOptions()
  const { shown, setOption, usage } = options ?? own
  const percent = usage
    ? Math.min(100, Math.round((usage.used / usage.size) * 100))
    : 0
  const live = callOf(call).on
  return (
    <Popover>
      <PopoverTrigger
        type="button"
        className="orb-menu-button"
        data-live={live || undefined}
        aria-label={`Options, ${percent}% of context used`}
        title="Options"
      >
        <svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true">
          <circle className="orb-ring-track" cx="12" cy="12" r="9" />
          <circle
            className="orb-ring-fill"
            data-full={percent > 90 || undefined}
            cx="12"
            cy="12"
            r="9"
            strokeDasharray={RING}
            strokeDashoffset={RING * (1 - percent / 100)}
          />
          <circle cx="8.5" cy="12" r="1.15" />
          <circle cx="12" cy="12" r="1.15" />
          <circle cx="15.5" cy="12" r="1.15" />
        </svg>
      </PopoverTrigger>
      <PopoverContent
        side={side}
        align="end"
        sideOffset={10}
        container={container}
        className="orb-menu"
      >
        {call ? <Voice name={name} call={call} /> : null}
        {shown.length ? (
          <section className="orb-menu-section" aria-label="Options">
            {shown.map((o) =>
              o.type === "select" ? (
                <Pick key={o.id} option={o} set={(v) => setOption(o.id, v)} />
              ) : o.type === "boolean" ? (
                <label
                  key={o.id}
                  className="orb-menu-row"
                  title={o.description ?? undefined}
                >
                  <span>{o.name}</span>
                  <Switch
                    checked={o.currentValue}
                    onCheckedChange={(on) => setOption(o.id, on)}
                  />
                </label>
              ) : null
            )}
          </section>
        ) : null}
        {children ? (
          <section className="orb-menu-section">{children}</section>
        ) : null}
        {usage ? (
          <section
            className="orb-menu-section orb-menu-context"
            aria-label="Context"
          >
            <ContextDetails usage={usage} />
          </section>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

/** The call: one row that starts it, or, during it, what it is doing and its controls. */
function Voice({ name, call: own }: { name: string; call: OrbCall }) {
  const call = callOf(own)
  const muted = voiceStore((s) => s.micMuted)
  const device = voiceStore((s) => s.micDeviceId)
  if (!call.on)
    return (
      <section className="orb-menu-section">
        <button type="button" className="orb-menu-voice" onClick={own.start}>
          <span className="orb-menu-voice-icon" aria-hidden="true">
            <AudioLines size={18} />
          </span>
          <span>
            <strong>Talk to {name}</strong>
            {/* The page has one call: starting one here ends another chat's. */}
            <small>
              {own.elsewhere
                ? "Ends the call in the other chat"
                : "or double-click the orb"}
            </small>
          </span>
        </button>
      </section>
    )
  return (
    <section className="orb-menu-section orb-menu-call" aria-label="Voice call">
      <p className="orb-menu-status" aria-live="polite">
        <span className="orb-menu-live" aria-hidden="true" />
        {!call.connected
          ? "Connecting…"
          : call.speaking
            ? `${name} is speaking`
            : muted
              ? "Muted"
              : "Listening"}
      </p>
      <div className="orb-menu-controls">
        <button
          type="button"
          className="orb-menu-icon"
          aria-pressed={muted}
          disabled={!call.connected}
          onClick={() => voiceStore.getState().setMicMuted(!muted)}
          title={muted ? "Unmute microphone" : "Mute microphone"}
          aria-label={muted ? "Unmute microphone" : "Mute microphone"}
        >
          {muted ? <MicOff size={16} /> : <Mic size={16} />}
        </button>
        <MicSelector
          onValueChange={(id) => voiceStore.getState().setMicDeviceId(id)}
          value={device}
        >
          <MicSelectorTrigger
            aria-label="Microphone"
            className="orb-menu-mic"
            variant="ghost"
          />
          <MicSelectorContent align="end" side="top">
            <MicSelectorInput />
            <MicSelectorList>
              <MicSelectorEmpty />
            </MicSelectorList>
          </MicSelectorContent>
        </MicSelector>
        <button type="button" className="orb-menu-end" onClick={own.end}>
          <PhoneOff size={15} aria-hidden="true" />
          End
        </button>
      </div>
    </section>
  )
}

// Each permission mode's mark and hint, by the engine's value; a mode added later is drawn by its name alone. Bypassing
// permissions is marked as the risk it is.
const MODE: Record<
  string,
  { icon: LucideIcon; hint: string; risky?: boolean }
> = {
  default: { icon: Hand, hint: "Asks before it acts" },
  acceptEdits: { icon: FilePen, hint: "Edits without asking" },
  plan: { icon: ListChecks, hint: "Reads, then plans" },
  bypassPermissions: { icon: ShieldOff, hint: "Never asks", risky: true },
}

/** One select: its name, over a control fitted to it. Thinking is a scale, drawn as rising bars; a
 * few choices are tiles, one click each; a long list opens in place. */
function Pick({ option, set }: { option: Select; set(value: string): void }) {
  const choices = choicesOf(option)
  const control =
    option.category === "thought_level" ? (
      <Levels option={option} choices={choices} set={set} />
    ) : choices.length <= 4 ? (
      <Tiles option={option} choices={choices} set={set} />
    ) : (
      <List option={option} choices={choices} set={set} />
    )
  return (
    <div className="orb-menu-pick" title={option.description ?? undefined}>
      <div className="orb-menu-pick-head">
        <span id={`orb-${option.id}`}>{option.name}</span>
      </div>
      {control}
    </div>
  )
}

type Props = {
  option: Select
  choices: { value: string; name: string }[]
  set(value: string): void
}

function Tiles({ option, choices, set }: Props) {
  return (
    <div
      className="orb-menu-tiles"
      role="radiogroup"
      aria-labelledby={`orb-${option.id}`}
    >
      {choices.map((c) => {
        const mark = option.category === "mode" ? MODE[c.value] : undefined
        const Icon = mark?.icon
        return (
          <button
            key={c.value}
            type="button"
            role="radio"
            aria-checked={c.value === option.currentValue}
            data-risky={mark?.risky || undefined}
            title={mark?.hint}
            onClick={() => set(c.value)}
          >
            {Icon ? <Icon size={16} aria-hidden="true" /> : null}
            <span>{c.name}</span>
          </button>
        )
      })}
    </div>
  )
}

// A level that turns thinking off is lit by no other level.
const isOff = (c: { value: string }) => c.value === "off" || c.value === "none"

function Levels({ option, choices, set }: Props) {
  const at = choices.findIndex((c) => c.value === option.currentValue)
  return (
    <div
      className="orb-menu-levels"
      role="radiogroup"
      aria-labelledby={`orb-${option.id}`}
    >
      {choices.map((c, i) => (
        <button
          key={c.value}
          type="button"
          role="radio"
          aria-checked={i === at}
          data-off={isOff(c) || undefined}
          data-on={(i <= at && !isOff(c)) || undefined}
          style={{ "--level": (i + 1) / choices.length } as CSSProperties}
          onClick={() => set(c.value)}
        >
          <span className="orb-menu-bar" />
          {c.name}
        </button>
      ))}
    </div>
  )
}

function List({ option, choices, set }: Props) {
  const [open, setOpen] = useState(false)
  const current = choices.find((c) => c.value === option.currentValue)
  return (
    <div className="orb-menu-choice" data-open={open || undefined}>
      <button
        type="button"
        className="orb-menu-row"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span>{current?.name ?? option.currentValue}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open ? (
        <div
          className="orb-menu-list"
          role="radiogroup"
          aria-labelledby={`orb-${option.id}`}
        >
          {choices.map((c) => (
            <button
              key={c.value}
              type="button"
              role="radio"
              aria-checked={c.value === option.currentValue}
              onClick={() => {
                set(c.value)
                setOpen(false)
              }}
            >
              {c.name}
              {c.value === option.currentValue ? (
                <Check size={14} aria-hidden="true" />
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
