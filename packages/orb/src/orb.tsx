// The chat as an orb: the prompt under it and the conversation above it, ported from the desktop library's
// examples/orb (HALCYON). Docked, it rests in a corner of its box and is dragged by the orb itself. It is drawn inside
// harness-ui's AgentProvider, so it talks to the same agent with the same tools as the thread; it is drawn with
// assistant-ui's primitives over that provider. What the agent asks of the person keeps harness-ui's own parts, so an
// answer goes back as harness-ui's thread sends it. The host draws it in a positioned box (.orb-layer fills it) and
// decides what shape it takes, whether it is docked, and what the menu offers beyond the agent's options.
import {
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react"
import {
  AuiIf,
  ComposerPrimitive,
  MessagePartPrimitive,
  MessagePrimitive,
  ThreadListPrimitive,
  ThreadPrimitive,
  useAuiState,
} from "@assistant-ui/react"
import { useAgent } from "@harness-ui/ui"
import { AgentQueue } from "@harness-ui/ui/components/agent-queue"
import {
  Alert,
  AlertAction,
  AlertDescription,
} from "@harness-ui/ui/components/alert"
import {
  StandaloneApproval,
  ToolWithApproval,
} from "@harness-ui/ui/components/approval"
import { ElicitationPrompt } from "@harness-ui/ui/components/elicitation"
import { SubagentCard, useSubagents } from "@harness-ui/ui/components/subagents"
import { MarkdownText } from "@harness-ui/ui/components/assistant-ui/elements/markdown-text"
import { animate, stagger } from "motion"
import {
  clamp,
  useLean,
  useReducedMotion,
  useTurnRate,
  type FormProps,
  type State,
} from "./orb-forms"
import { OrbMenu, useCall, type MenuOptions } from "./orb-menu"
import { Starters } from "./orb-starters"

/** What the agent is doing. An approval or a question holds the turn: the last message requires an action. In a
 * call, the orb speaks as the voice does and listens while the person may talk. */
function useOrbState(): State {
  const running = useAuiState((s) => s.thread.isRunning)
  const waiting = useAuiState(
    (s) => s.thread.messages.at(-1)?.status?.type === "requires-action"
  )
  const typing = useAuiState((s) => s.composer.text.trim().length > 0)
  const call = useCall()
  if (waiting) return "attention"
  if (call.speaking) return "speaking"
  if (running) return "busy"
  return typing || call.connected ? "listening" : "idle"
}

/** The last answer's text, once it is complete: only a complete answer rises as a caption. */
function useAnswer() {
  return useAuiState((s) => {
    const m = s.thread.messages.at(-1)
    if (
      s.thread.isRunning ||
      m?.role !== "assistant" ||
      m.status?.type !== "complete"
    )
      return ""
    return m.content
      .flatMap((p) => (p.type === "text" ? [p.text] : []))
      .join(" ")
      .trim()
  })
}
// An answer this long or shorter is a caption; a longer one opens the conversation.
const SHORT = 240

/** Where the person dragged the docked orb, held by its box's edges nearest it, so what opens beside it grows
 * away from them: in the upper half it is held by its top and its conversation opens below it; in the left half, by
 * its left. x and y are its distance from those edges. */
type Spot = { x: number; y: number; below: boolean; rightward: boolean }
const savedSpot = (key: string): Spot | undefined => {
  try {
    const s = JSON.parse(localStorage.getItem(key) ?? "null")
    return typeof s?.x === "number" && typeof s?.y === "number" ? s : undefined
  } catch {
    return undefined
  }
}
const styleOf = ({ x, y, below, rightward }: Spot): CSSProperties => ({
  ...(rightward ? { left: x, right: "auto" } : { right: x }),
  ...(below ? { top: y, bottom: "auto" } : { bottom: y }),
})

/** The call the orb takes part in, when the host has one: its call's code, drawn hidden for the call to run, and how
 * to start and end it and stop it speaking. Without it, the orb offers no call. */
export type OrbVoice = {
  call: ReactNode
  start(): void
  end(): void
  stopSpeaking(): void
}

export type OrbProps = {
  /** The agent's name, as the greeting and the prompt say it. */
  name: string
  /** The orb's shape; the glass sphere when none. */
  form?: ComponentType<FormProps>
  /** Rests in a corner of its box, to be dragged, instead of at its centre. */
  docked?: boolean
  /** Where the docked orb is kept, in localStorage, once dragged. */
  spotKey?: string
  /** Where the menu is drawn; the body when none. */
  container?: HTMLElement
  /** The options the menu shows; the agent's own when none. */
  options?: MenuOptions
  voice?: OrbVoice
  /** Apps offered before a conversation, each sent as "Open <app>". */
  apps?: string[]
  /** The host's own rows in the menu, after the agent's options. */
  children?: ReactNode
}

export function Orb({
  name,
  form: Form = Glass,
  docked = false,
  spotKey = "harness-ui.orb-spot",
  container,
  options,
  voice,
  apps = [],
  children,
}: OrbProps) {
  const { error, dismissError } = useAgent()
  const running = useAuiState((s) => s.thread.isRunning)
  const state = useOrbState()
  const empty = useAuiState((s) => s.thread.messages.length === 0)
  // The conversation shows while there is one, unless it is hidden; a new message shows it again. Hiding is kept as the
  // last message's id it was done at, so it lapses with the next message, in this thread or another.
  const last = useAuiState((s) => s.thread.messages.at(-1)?.id)
  const [foldedAt, setFoldedAt] = useState<string>(),
    folded = !!last && foldedAt === last
  // A short answer rises as a caption instead; "Show conversation" opens the whole conversation, until the next message.
  const [expandedAt, setExpandedAt] = useState<string>(),
    expanded = !!last && expandedAt === last
  const answer = useAnswer()
  const caption =
    !!answer && answer.length <= SHORT && !error && !expanded && !folded
  // Docked, the orb is moved by dragging the orb itself, kept inside its box, and stays where it is dropped.
  const layer = useRef<HTMLDivElement>(null)
  const [spot, setSpot] = useState(() => savedSpot(spotKey))
  const drag = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!docked || e.button !== 0) return
    e.preventDefault()
    const handle = e.currentTarget,
      el = layer.current!
    const room = el.parentElement!.getBoundingClientRect(),
      box = el.getBoundingClientRect()
    const from = {
      x: e.clientX,
      y: e.clientY,
      left: box.left - room.left,
      top: box.top - room.top,
    }
    const at = (m: { clientX: number; clientY: number }): Spot => {
      const left = clamp(
        from.left + m.clientX - from.x,
        0,
        Math.max(0, room.width - box.width)
      )
      const top = clamp(
        from.top + m.clientY - from.y,
        0,
        Math.max(0, room.height - box.height)
      )
      const below = top + box.height / 2 < room.height / 2,
        rightward = left + box.width / 2 < room.width / 2
      return {
        x: rightward ? left : room.width - left - box.width,
        y: below ? top : room.height - top - box.height,
        below,
        rightward,
      }
    }
    handle.setPointerCapture(e.pointerId)
    const move = (m: PointerEvent) => setSpot(at(m))
    const up = (m: PointerEvent) => {
      const dropped = at(m)
      setSpot(dropped)
      try {
        localStorage.setItem(spotKey, JSON.stringify(dropped))
      } catch {
        // no storage: the spot lasts the page
      }
    }
    // Capture is lost after pointerup and after pointercancel alike, so the listeners go either way.
    const done = () => {
      handle.removeEventListener("pointermove", move)
      handle.removeEventListener("pointerup", up)
      handle.removeEventListener("lostpointercapture", done)
    }
    handle.addEventListener("pointermove", move)
    handle.addEventListener("pointerup", up)
    handle.addEventListener("lostpointercapture", done)
  }
  const placed = docked && spot
  const call = useCall()
  const toggleCall = voice && (() => (call.on ? voice.end() : voice.start()))
  return (
    // The chat's own UI, which harness-ui's page tools leave out of what they show the agent.
    <div
      ref={layer}
      data-harness-ui-private
      className={`orb-layer ${docked ? "docked" : ""} ${placed && spot.below ? "below" : ""} ${placed && spot.rightward ? "rightward" : ""}`}
      style={placed ? styleOf(spot) : undefined}
    >
      {/* The call's code, harness-ui's: it must stay drawn for a call to run, but its buttons are the menu's here. */}
      {voice ? <div hidden>{voice.call}</div> : null}
      {caption ? (
        <figure className="orb-caption" aria-live="polite">
          <p>
            <Reveal text={answer} ms={28} />
          </p>
          <button type="button" onClick={() => setExpandedAt(last)}>
            Show conversation
          </button>
        </figure>
      ) : null}
      {!empty && !folded && !caption ? (
        <section className="orb-talk" aria-label="Conversation">
          <header className="orb-talk-head">
            <ThreadListPrimitive.New disabled={running}>
              New conversation
            </ThreadListPrimitive.New>
            <button
              type="button"
              onClick={() => setFoldedAt(last)}
              aria-label="Hide the conversation"
            >
              Hide
            </button>
          </header>
          <ThreadPrimitive.Viewport className="orb-scroll">
            <ThreadPrimitive.Messages>
              {() => <Message />}
            </ThreadPrimitive.Messages>
          </ThreadPrimitive.Viewport>
        </section>
      ) : null}
      {empty && !docked ? (
        <div className="orb-greeting">
          <h1>
            <Reveal text={name} ms={90} />
          </h1>
          <p>
            <Reveal text={greeting()} ms={35} />
          </p>
        </div>
      ) : null}
      {folded && !empty ? (
        <button
          type="button"
          className="orb-unfold"
          onClick={() => setFoldedAt(undefined)}
        >
          Show conversation
        </button>
      ) : null}
      <div className="orb">
        {/* Double-clicking the orb starts a call, or ends the one on; a click while it speaks stops the speech, as
            harness-ui's call orb does. Enter does what a double-click does. */}
        <div className="orb-sky">
          <div
            className="orb-handle"
            role="button"
            tabIndex={0}
            aria-label={
              !voice
                ? name
                : call.on
                  ? `End the call with ${name}`
                  : `Talk to ${name}`
            }
            title={
              [
                voice &&
                  (call.on
                    ? "Double-click to end the call"
                    : "Double-click to talk"),
                docked && "drag to move",
              ]
                .filter(Boolean)
                .join(", ") || undefined
            }
            onPointerDown={drag}
            onClick={call.speaking ? voice?.stopSpeaking : undefined}
            onDoubleClick={toggleCall}
            onKeyDown={(e) => {
              if (
                toggleCall &&
                !e.repeat &&
                (e.key === "Enter" || e.key === " ")
              ) {
                e.preventDefault()
                toggleCall()
              }
            }}
          >
            <Form state={state} size={docked ? 82 : empty ? 360 : 240} />
          </div>
          {empty && !docked ? <Starters apps={apps} /> : null}
        </div>
        <ComposerPrimitive.Root className="orb-prompt">
          <div className="orb-notices">
            {error ? (
              <Alert variant="destructive">
                <AlertDescription>{error.message}</AlertDescription>
                <AlertAction>
                  <button type="button" onClick={dismissError}>
                    Dismiss
                  </button>
                </AlertAction>
              </Alert>
            ) : null}
            <AgentQueue />
          </div>
          <div className="orb-composer">
            <ComposerPrimitive.Input
              className="orb-input"
              placeholder={
                running ? "Working… you can keep typing" : `Ask ${name}`
              }
              rows={1}
              autoFocus
              submitMode="enter"
              addAttachmentOnPaste={false}
            />
            {/* At the centre there is room below the prompt; docked, the menu opens away from the edge. */}
            <OrbMenu
              name={name}
              side={docked && !(placed && spot.below) ? "top" : "bottom"}
              container={container}
              options={options}
              voice={voice}
            >
              {children}
            </OrbMenu>
            <AuiIf condition={(s) => s.composer.canCancel}>
              <ComposerPrimitive.Cancel className="orb-send" aria-label="Stop">
                <span className="orb-stop-icon" />
              </ComposerPrimitive.Cancel>
            </AuiIf>
            <AuiIf condition={(s) => !s.composer.canCancel}>
              <ComposerPrimitive.Send className="orb-send" aria-label="Send">
                <svg
                  viewBox="0 0 24 24"
                  width="18"
                  height="18"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 19V5M6 11l6-6 6 6" />
                </svg>
              </ComposerPrimitive.Send>
            </AuiIf>
          </div>
        </ComposerPrimitive.Root>
      </div>
    </div>
  )
}

/** The greeting for the person's time of day. */
const greeting = (hour = new Date().getHours()) =>
  hour < 5
    ? "Working late?"
    : hour < 12
      ? "Good morning."
      : hour < 18
        ? "Good afternoon."
        : "Good evening."

function Message() {
  const role = useAuiState((s) => s.message.role)
  return role === "user" ? (
    <MessagePrimitive.Root className="orb-msg user">
      <MessagePrimitive.Parts />
    </MessagePrimitive.Root>
  ) : (
    <AssistantMessage />
  )
}

function AssistantMessage() {
  const { tasks, home, childOf } = useSubagents()
  const id = useAuiState((s) => s.message.id)
  const isLast = useAuiState((s) => s.message.isLast)
  const status = useAuiState((s) => s.message.status)
  const thinking = useAuiState(
    (s) =>
      s.message.status?.type === "running" && s.message.content.length === 0
  )
  return (
    <MessagePrimitive.Root className="orb-msg agent">
      {thinking ? (
        <div className="orb-thinking">
          <span />
          <span />
          <span />
        </div>
      ) : null}
      <MessagePrimitive.Parts>
        {({ part }) => {
          if (childOf(part)) return false
          if (part.type === "text") return <MarkdownText />
          if (part.type === "tool-call")
            return part.toolUI ?? <ToolWithApproval {...part} />
          if (part.type === "image") return <MessagePartPrimitive.Image />
          return null
        }}
      </MessagePrimitive.Parts>
      {/* A subagent's task can wait for approval before it has a part in the thread. */}
      {[...tasks.keys()]
        .filter((task) => (home.has(task) ? home.get(task) === id : isLast))
        .map((task) => (
          <SubagentCard key={task} id={task} />
        ))}
      {status?.type === "incomplete" ? (
        <p role="status">
          {status.reason === "cancelled" ? "Stopped" : "Incomplete answer"}
        </p>
      ) : null}
      {isLast ? (
        <>
          <ElicitationPrompt />
          <StandaloneApproval />
        </>
      ) : null}
    </MessagePrimitive.Root>
  )
}

/** Text that appears word by word. */
function Reveal({ text, ms }: { text: string; ms: number }) {
  const reduced = useReducedMotion()
  const ref = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (reduced) return
    const words = animate(
      ref.current!.children,
      {
        opacity: [0, 1],
        y: ["0.35em", "0em"],
        filter: ["blur(6px)", "blur(0px)"],
      },
      { delay: stagger(ms / 1000), duration: 0.7, ease: [0.25, 1, 0.5, 1] }
    )
    return () => words.stop()
  }, [text, ms, reduced])
  return (
    <span ref={ref} key={text}>
      {text.match(/\S+\s*|\s+/g)?.map((w, i) => (
        <span key={i} className="orb-word">
          {w}
        </span>
      ))}
    </span>
  )
}

// How fast the light inside the orb turns in each state.
const SPEED: Record<State, number> = {
  idle: 1,
  listening: 2.4,
  busy: 6,
  attention: 1.8,
  speaking: 3.2,
}

/** The orb: a glass sphere with light turning inside it and two halos round it, which turn faster and pulse as the
 * agent works, and which leans toward the pointer. CSS draws and runs it (orb.css), the compositor turning its
 * lights; this sets only how fast they turn and where the pointer is. */
export function Glass({ state, size }: FormProps) {
  const reduced = useReducedMotion()
  const root = useRef<HTMLDivElement>(null)
  useLean(root, reduced)
  useTurnRate(root, SPEED[state], reduced)
  return (
    <div
      ref={root}
      className={`eye form-glass ${state}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <div className="g-caustic" />
      <div className="g-halo h1">
        <div className="g-spin" />
      </div>
      <div className="g-sphere">
        <div className="g-light a" />
        <div className="g-light b" />
        <div className="g-light c" />
        <div className="g-core" />
        <div className="g-fresnel" />
        <div className="g-spec" />
        <div className="g-spec small" />
      </div>
      <div className="g-halo h2">
        <div className="g-spin" />
      </div>
    </div>
  )
}
