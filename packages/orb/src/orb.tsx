// The chat as an orb: the prompt under it and the conversation above it, ported from the desktop library's
// examples/orb (HALCYON). Docked, it rests in a corner of its box and is dragged by the orb itself. It is drawn inside
// harness-ui's AgentProvider, so it talks to the same agent with the same tools as the thread, and its conversation
// is the thread's own: each message is the thread's (ThreadMessage) with the agent's parts in the thread's slots
// (agentComponents), and its prompt is the composer's parts in one row. A host turns a part off or replaces it by the
// slot (`components`), as AgentThread's. The host draws it in a positioned box (.orb-layer fills it) and decides what
// shape it takes, whether it is docked, and what the menu offers beyond the agent's options.
import {
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react"
import {
  ComposerPrimitive,
  ThreadListPrimitive,
  ThreadPrimitive,
  useAuiEvent,
  useAuiState,
} from "@assistant-ui/react"
import { useInterrupts } from "@harness-ui/react"
import {
  agentComponents,
  ComposerSend,
  ThreadComponentsProvider,
  ThreadLoadEarlier,
  ThreadMessage,
  useAgent,
  useMcpAppPane,
  useThreadComponents,
  type ThreadComponents,
} from "@harness-ui/ui"
import { ComposerAttachments } from "@harness-ui/ui/components/assistant-ui/elements/attachment.aui"
import { ComposerQuotePreview } from "@harness-ui/ui/components/assistant-ui/elements/quote.aui"
import { useModalSize } from "@harness-ui/ui/components/assistant-ui/utils/modal-size"
import { useRunningCall } from "@harness-ui/ui/components/tool"
import { getVoiceSession, useVoiceCall, type VoiceSessionConfig } from "@harness-ui/voice"
import { animate, stagger } from "motion"
import { motion, useDragControls } from "motion/react"
import {
  autoUpdate,
  flip,
  offset,
  shift,
  size,
  useFloating,
  type Placement,
} from "@floating-ui/react-dom"
import {
  useLean,
  useReducedMotion,
  useTurnRate,
  type FormProps,
  type State,
} from "./orb-forms"
import { captionOf, shortPlainAnswer } from "./caption"
import { OrbAppWindow } from "./orb-app-window"
import { OrbChats } from "./orb-chats"
import { Shield } from "./orb-shield"
import { OrbMenu, type MenuOptions } from "./orb-menu"
import { Starters } from "./orb-starters"

/** The chat's voice call, as this orb has it (useVoiceCall): the page's one call, if it is this chat's. */
export type OrbCall = ReturnType<typeof useVoiceCall>

/** Whether an approval or a question holds the turn: the last message requires an action, or an interrupt is open
 * (react-ag-ui marks a message complete when its run pauses on one, thread.aui.tsx). */
function useWaiting() {
  const asked = useInterrupts().length > 0
  const requires = useAuiState(
    (s) => s.thread.messages.at(-1)?.status?.type === "requires-action"
  )
  return asked || requires
}

/** What the agent is doing. In a call, the orb speaks as the voice does and listens while the person may talk. */
function useOrbState(call: OrbCall, waiting: boolean): State {
  const running = useAuiState((s) => s.thread.isRunning)
  const typing = useAuiState((s) => s.composer.text.trim().length > 0)
  if (waiting) return "attention"
  if (call.state === "speaking") return "speaking"
  if (running) return "busy"
  return typing || call.status === "connected" ? "listening" : "idle"
}

/** The last answer's text, once it is complete and its turn has no MCP app (captionOf). */
function useAnswer() {
  return useAuiState((s) => (s.thread.isRunning ? "" : captionOf(s.thread.messages)))
}

/** The corner of its box the docked orb rests in: dropped, it snaps to the nearest, as a picture-in-picture window or
 * a chat launcher does; what rises over it opens away from that corner. */
export type Corner = "br" | "bl" | "tr" | "tl"
const CORNERS: Corner[] = ["br", "bl", "tr", "tl"]
const savedCorner = (key: string, first: Corner): Corner => {
  try {
    const kept = localStorage.getItem(key)
    if (kept && CORNERS.includes(kept as Corner)) return kept as Corner
    // The spot an earlier orb kept: held by its box's edges nearest it, below in the upper half, rightward in the left.
    const spot = JSON.parse(kept ?? "null") as { below?: unknown; rightward?: unknown } | null
    if (typeof spot?.below === "boolean" && typeof spot.rightward === "boolean")
      return `${spot.below ? "t" : "b"}${spot.rightward ? "l" : "r"}` as Corner
  } catch {
    // no storage, or nothing kept that names a corner
  }
  return first
}
// Where what rises over the docked orb opens, by its corner: away from it, up from a bottom one and down from a top one,
// along the orb's side. A host gives its own (placement).
const AWAY: Record<Corner, Placement> = { br: "top-end", bl: "top-start", tr: "bottom-end", tl: "bottom-start" }
export const orbPlacement = (corner: Corner): Placement => AWAY[corner]

/** The chat's voice call, when the host offers one: its credentials, as VoiceCall takes them, and the chat's own voice
 * session, drawn in the chat (DictationVoice, the chat's own AI); none when the page's session (ElevenLabsVoice) is drawn
 * once elsewhere. Without it, the orb offers no call. */
export type OrbVoice = {
  credentials: () => Promise<VoiceSessionConfig>
  session?: ReactNode
}

export type OrbProps = {
  /** The agent's name, as the greeting and the prompt say it. */
  name: string
  /** Which complete answers rise beside the orb as a caption instead of opening the conversation: true, short plain
   *  text (shortPlainAnswer); false, none; or the host's own test of the answer's text. An answer whose turn has an
   *  MCP app opens the conversation whatever this says: the app is there. */
  captions?: boolean | ((text: string) => boolean)
  /** Where what rises over the docked orb opens, by its corner, as a Floating UI placement; orbPlacement when none. */
  placement?: (corner: Corner) => Placement
  /** The orb's shape; the glass sphere when none. */
  form?: ComponentType<FormProps>
  /** Rests in a corner of its box, to be dragged, instead of at its centre. */
  docked?: boolean
  /** Where the docked orb's corner is kept, in localStorage, once it is dragged to another; its conversation's size,
   *  once it is resized, is kept at the same key with "-size". */
  spotKey?: string
  /** The corner the docked orb rests in until it is dragged to another; bottom-right when none. */
  defaultCorner?: Corner
  /** Where the menu is drawn; the body when none. */
  container?: HTMLElement
  /** The options the menu shows; the agent's own when none. */
  options?: MenuOptions
  voice?: OrbVoice
  /** Apps offered before a conversation, each sent as "Open <app>". */
  apps?: string[]
  /** The host's own rows in the menu, after the agent's options. */
  children?: ReactNode
  /** The thread's slots, over the agent's (agentComponents), as AgentThread takes them: one set undefined is left out. */
  components?: ThreadComponents
}

export function Orb({ components, ...props }: OrbProps) {
  return (
    <ThreadComponentsProvider components={{ ...agentComponents, ...components }}>
      <OrbChat {...props} />
    </ThreadComponentsProvider>
  )
}

// The docked conversation's least size.
const MIN_TALK = { width: 320, height: 220 }
const noCredentials = async () => ({})

function OrbChat({
  name,
  captions = true,
  placement = orbPlacement,
  form: Form = Glass,
  docked = false,
  spotKey = "harness-ui.orb-spot",
  defaultCorner = "br",
  container,
  options,
  voice,
  apps = [],
  children,
}: Omit<OrbProps, "components">) {
  const { error } = useAgent()
  const { ComposerTriggers, ComposerQueue } = useThreadComponents()
  // An MCP app open in the window: its view is drawn from the conversation, which stays usable for it when folded.
  const appInWindow = Boolean(useMcpAppPane())
  const call = useVoiceCall(voice?.credentials ?? noCredentials)
  const running = useAuiState((s) => s.thread.isRunning)
  const waiting = useWaiting()
  const state = useOrbState(call, waiting)
  const step = useRunningCall()
  const empty = useAuiState((s) => s.thread.messages.length === 0)
  // The conversation shows while there is one, unless it is hidden; a new message shows it again. Hiding is kept as the
  // last message's id it was done at, so it lapses with the next message, in this thread or another.
  const last = useAuiState((s) => s.thread.messages.at(-1)?.id)
  const [foldedAt, setFoldedAt] = useState<string>(),
    folded = !!last && foldedAt === last
  // A short answer rises as a caption instead; "Show conversation" opens the whole conversation, until the next message.
  const [expandedAt, setExpandedAt] = useState<string>(),
    expanded = !!last && expandedAt === last
  // The chats, over the conversation or in its place. One gone back to shows whole, not its last answer as a caption,
  // until its next run.
  const hasChats = useAuiState((s) => s.threads.threadIds.length > 0)
  const [listing, setListing] = useState(false)
  const [reopened, setReopened] = useState(false)
  useAuiEvent("thread.runStart", () => {
    setListing(false)
    setReopened(false)
  })
  const answer = useAnswer()
  const caption =
    !waiting && !reopened && !listing && !!answer && (captions === true ? shortPlainAnswer(answer) : captions !== false && captions(answer)) && !error && !expanded && !folded
  // Docked, the orb is dragged by the orb itself (motion's drag, from its handle only, so a click and a double-click
  // stay the orb's) and, dropped, snaps to the nearest corner of its box, sliding there (motion's layout animation).
  const layer = useRef<HTMLDivElement>(null)
  const [corner, setCorner] = useState(() => savedCorner(spotKey, defaultCorner))
  const dragging = useDragControls()
  const [moving, setMoving] = useState(false)
  const drop = () => {
    const eyeEl = layer.current?.querySelector(".orb-handle")
    if (!layer.current || !eyeEl) return // gone while it was dragged
    const room = layer.current.getBoundingClientRect()
    const eye = eyeEl.getBoundingClientRect()
    const x = eye.left + eye.width / 2 - room.left,
      y = eye.top + eye.height / 2 - room.top
    const next = `${y < room.height / 2 ? "t" : "b"}${x < room.width / 2 ? "l" : "r"}` as Corner
    setCorner(next)
    try {
      localStorage.setItem(spotKey, next)
    } catch {
      // no storage: the corner lasts the page
    }
  }
  // What rises over the docked orb is placed by Floating UI against it: opened away from its corner, flipped, shifted
  // or made smaller only when the screen has no room there. Not by a transform, which would hold an MCP app open in
  // its window inside it.
  const {
    refs: { setReference, setFloating },
    floatingStyles,
    placement: placed,
    update,
  } = useFloating({
    strategy: "fixed",
    placement: placement(corner),
    transform: false,
    whileElementsMounted: docked ? autoUpdate : undefined,
    middleware: [
      offset(10),
      flip({ padding: 12 }),
      shift({ padding: 12 }),
      size({
        padding: 12,
        apply({ availableWidth, availableHeight, elements }) {
          elements.floating.style.setProperty("--avail-w", `${Math.max(300, availableWidth)}px`)
          elements.floating.style.setProperty("--avail-h", `${Math.max(160, availableHeight)}px`)
        },
      }),
    ],
  })
  // Docked, the conversation is sized from its corner away from the orb, the way it was placed, by the modal's own
  // resize; its size is capped to the room there is (orb.css's --avail-w, --avail-h).
  const talk = useRef<HTMLElement>(null)
  const [side, align] = placed.split("-")
  const beside = side === "left" || side === "right"
  const grows = {
    x: side === "left" || (!beside && align !== "start") ? 1 : -1,
    y: side === "top" || (beside && align === "end") ? 1 : -1,
  } as const
  const { size: sized, reset, handleProps } = useModalSize(talk, { storageKey: `${spotKey}-size`, min: MIN_TALK, grows })
  const collapsed = folded || caption
  const onCall = call.status === "connecting" || call.status === "connected"
  const toggleCall = voice && (() => (onCall ? call.end() : call.start()))
  const stopSpeaking = () => getVoiceSession()?.stopSpeaking?.()
  return (
    // The chat's own UI, which harness-ui's page tools leave out of what they show the agent.
    <div
      ref={layer}
      data-harness-ui-private
      className={`orb-layer ${docked ? "docked" : ""}`}
      data-corner={docked ? corner : undefined}
    >
      {/* The chat's own voice session (DictationVoice), drawn in the chat: it draws nothing. */}
      {voice?.session}
      {moving ? <Shield /> : null}
      {/* What rises over the orb: the greeting, a caption, the conversation, or the button that brings it back. */}
      <div
        ref={docked ? setFloating : undefined}
        className="orb-above"
        style={docked ? floatingStyles : undefined}
      >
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
        {/* Folded or under a caption, the conversation is collapsed, not removed: an MCP app open in its window is
            drawn from its answer (mcp-apps.tsx), so the answer stays. */}
        {!empty || listing ? (
          <section
            ref={talk}
            className="orb-talk"
            aria-label={listing ? "Chats" : "Conversation"}
            data-collapsed={collapsed || undefined}
            data-listing={listing || undefined}
            inert={collapsed && !appInWindow}
            style={
              docked && sized && !collapsed
                ? { width: `min(${sized.width}px, var(--avail-w, 90vw))`, height: `min(${sized.height}px, var(--avail-h, 70dvh))`, maxHeight: "none" }
                : undefined
            }
          >
            {docked && !collapsed ? (
              <button
                type="button"
                className="orb-talk-grip"
                data-corner={`${grows.y === 1 ? "t" : "b"}${grows.x === 1 ? "l" : "r"}`}
                aria-label="Resize the conversation (arrow keys)"
                title="Drag to resize, double-click for the usual size"
                {...handleProps}
                onDoubleClick={reset}
              />
            ) : null}
            {/* Collapsed, its own parts take no focus; not the scroll area, whose app layer holds an app in its window. */}
            <header className="orb-talk-head" inert={collapsed}>
              <ThreadListPrimitive.New disabled={running} onClick={() => setListing(false)}>
                New conversation
              </ThreadListPrimitive.New>
              {hasChats ? (
                <button type="button" aria-pressed={listing} onClick={() => setListing(!listing)}>
                  Chats
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => {
                  setListing(false)
                  setFoldedAt(last)
                }}
                aria-label={empty ? "Hide the chats" : "Hide the conversation"}
              >
                Hide
              </button>
            </header>
            <div className="orb-body">
              {/* The thread's scroll area, where its MCP apps are placed (mcp-apps.tsx finds it by its data-slot). */}
              {!empty ? (
                <ThreadPrimitive.Viewport
                  className="orb-scroll"
                  data-slot="aui_thread-viewport"
                  turnAnchor="bottom"
                >
                  <div className="orb-messages" inert={collapsed || listing}>
                    <ThreadLoadEarlier />
                    <ThreadPrimitive.Messages>
                      {() => <ThreadMessage />}
                    </ThreadPrimitive.Messages>
                  </div>
                </ThreadPrimitive.Viewport>
              ) : null}
              {listing ? (
                <OrbChats
                  onPick={() => {
                    setListing(false)
                    setReopened(true)
                    setFoldedAt(undefined)
                  }}
                />
              ) : null}
            </div>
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
          // Hidden, it still says what the agent does, and that it waits for the person.
          <button
            type="button"
            className="orb-unfold"
            data-waiting={waiting || undefined}
            onClick={() => setFoldedAt(undefined)}
          >
            {waiting || running ? (
              <span className="orb-unfold-status" role="status">
                {waiting ? "Waiting for you" : (step ?? "Working…")}
              </span>
            ) : null}
            <span>Show conversation</span>
          </button>
        ) : null}
        {empty && hasChats && !listing ? (
          <button type="button" className="orb-unfold" onClick={() => setListing(true)}>
            Chats
          </button>
        ) : null}
      </div>
      <motion.div
        ref={setReference}
        className="orb"
        layout
        drag={docked}
        dragControls={dragging}
        dragListener={false}
        dragMomentum={false}
        dragSnapToOrigin
        onDrag={update}
        onDragStart={() => setMoving(true)}
        onDragEnd={() => {
          setMoving(false)
          drop()
        }}
      >
        {/* Double-clicking the orb starts a call, or ends the one on; a click while it speaks stops the speech, as
            harness-ui's call orb does. Enter does what a double-click does. */}
        <div className="orb-sky">
          <div
            className="orb-handle"
            // A button only when it has a call to start or end; without one it is the orb alone.
            role={toggleCall ? "button" : undefined}
            tabIndex={toggleCall ? 0 : undefined}
            aria-label={
              !voice
                ? undefined
                : onCall
                  ? `End the call with ${name}`
                  : `Talk to ${name}`
            }
            title={
              [
                voice &&
                  (onCall
                    ? "Double-click to end the call"
                    : "Double-click to talk"),
                docked && "drag to move",
              ]
                .filter(Boolean)
                .join(", ") || undefined
            }
            onPointerDown={(e) => {
              if (!docked || e.button !== 0) return
              e.preventDefault() // no text selected as it moves; its click and double-click still come
              dragging.start(e)
            }}
            onClick={call.state === "speaking" ? stopSpeaking : undefined}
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
        {/* The composer's parts in one row: the agent's commands (/) open over it, what goes with the next message
            and the thread's notices (an error, a sign-in, the queue) above it, and the composer's own actions. */}
        <ComposerPrimitive.TriggerPopoverRoot>
          <ComposerPrimitive.Root className="orb-prompt">
            {/* the popovers open over the prompt: anchored to it */}
            {ComposerTriggers ? (
              <div className="orb-triggers">
                <ComposerTriggers />
              </div>
            ) : null}
            <div className="orb-notices">
              {ComposerQueue ? <ComposerQueue /> : null}
              <ComposerQuotePreview />
              <ComposerAttachments />
            </div>
            <ComposerPrimitive.AttachmentDropzone className="orb-composer">
              <ComposerPrimitive.Input
                className="orb-input"
                placeholder={
                  running ? "Working… you can keep typing" : `Ask ${name}`
                }
                rows={1}
                autoFocus
                submitMode="enter"
                aria-label={`Ask ${name}`}
              />
              {/* At the centre there is room below the prompt; docked, the menu opens away from the edge. */}
              <OrbMenu
                name={name}
                side={docked && corner[0] === "b" ? "top" : "bottom"}
                container={container}
                options={options}
                call={voice ? call : undefined}
              >
                {children}
              </OrbMenu>
              <div className="orb-send-actions">
                <ComposerSend />
              </div>
            </ComposerPrimitive.AttachmentDropzone>
          </ComposerPrimitive.Root>
        </ComposerPrimitive.TriggerPopoverRoot>
      </motion.div>
      {/* An MCP app that needs room, in a window on the page: after what rises over the orb, so its title bar is
          over the conversation; its body lets the app's view, drawn from the answer, show and take the pointer. */}
      <OrbAppWindow />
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
