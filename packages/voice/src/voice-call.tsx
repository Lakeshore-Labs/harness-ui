// A voice chat on the open thread, in the composer as ChatGPT's: a start button, then the in-call controls. Mount
// inside AgentProvider (it uses the thread's runtime) with a provider's session mounted somewhere on the page.
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { ThreadRuntime } from "@assistant-ui/react"
import { MicIcon, MicOffIcon, Volume2Icon, VolumeXIcon, XIcon } from "lucide-react"
import { useAgent } from "@harness-ui/ui/components/agent-provider"
import { TooltipIconButton } from "@harness-ui/ui/components/assistant-ui/elements/tooltip-icon-button"
import {
  MicSelector,
  MicSelectorContent,
  MicSelectorEmpty,
  MicSelectorInput,
  MicSelectorList,
  MicSelectorTrigger,
} from "@harness-ui/ui/components/mic-selector"
import { Persona, type PersonaState, type PersonaVariant } from "@harness-ui/ui/components/persona"
import { cn } from "@harness-ui/ui/lib/utils"
import { sendToThread } from "./client-tools"
import { getVoiceSession, startRealtimeSession, stopRealtimeSession, voiceStore } from "./session"
import type { VoiceSessionConfig } from "./types"

// The orb's colour: Persona draws glint, halo, obsidian and command in --persona-ink (the theme's foreground by
// default); the voice's own, so it reads as live against a neutral theme.
const ink = "[--persona-ink:var(--color-indigo-500)] dark:[--persona-ink:var(--color-indigo-400)]"

/** The call as this chat (the AgentProvider it is drawn in) has it: how to start one on its open thread and end it,
 *  and its state as this chat sees it. A page has one call; started here while another chat has it, that one ends
 *  first. The call is the thread's it began on: another thread opened in the chat ends it, and so does the last view
 *  of the chat going (a call left running with nothing to show it). Any number of views may draw it. */
export function useVoiceCall(credentials: () => Promise<VoiceSessionConfig>) {
  const { runtime, steer, threadKey, threadKeyNow } = useAgent()
  // Read when the words are sent, so a new steer doesn't make a new thread for the call.
  const steerRef = useRef(steer)
  useLayoutEffect(() => {
    steerRef.current = steer
  }, [steer])

  // Another thread open in this chat than the call's: the call ends, as leaving a room ends a call in it. Checked by
  // every view, also as it mounts.
  useEffect(() => {
    const thread = voiceStore.getState().thread
    if (thread?.id === runtime.thread && thread.open && !thread.open()) void stopRealtimeSession()
  }, [runtime, threadKey])

  // The views of each chat: when the last goes (its thread or the page gone), the chat's call ends, a moment later, so
  // a remount (StrictMode's, a host's keyed one) keeps it.
  useEffect(() => {
    const chat = runtime.thread
    views.set(chat, (views.get(chat) ?? 0) + 1)
    return () => {
      const left = (views.get(chat) ?? 1) - 1
      if (left) views.set(chat, left)
      else views.delete(chat)
      // The call on now, if it is this chat's: one started after (a remount's, or through the API) is left alone.
      const thread = voiceStore.getState().thread
      if (thread?.id !== chat) return
      setTimeout(() => {
        if (!views.has(chat) && voiceStore.getState().thread === thread) stopRealtimeSession()
      })
    }
  }, [runtime])

  const start = () => {
    const thread = runtime.thread
    const at = threadKeyNow() // the conversation the call is on
    void startRealtimeSession(credentials, {
      id: thread,
      open: () => threadKeyNow() === at,
      // The voice's tools are the composer's actions: `message` sends as it does (agent-queue.tsx:45-57), into the
      // running turn (ACP steering), else a new turn; `stop` is its Stop (the thread's cancelRun, ACP session/cancel).
      send: (text) => sendToThread(thread, (s) => steerRef.current(s), text, () => threadKeyNow() === at),
      stop: () => thread.cancelRun(),
      watch: (hooks) => watchRuns(thread, hooks),
    })
  }
  // Ends this chat's call; another chat's is left alone.
  const end = () => void (voiceStore.getState().thread?.id === runtime.thread && stopRealtimeSession())
  return { start, end, ...useCallState() }
}

// A run's end, as agent-react watches it (src/index.ts:350-358): isRunning goes false. It stopped for the person when
// its last message waits on an interrupt (react-ag-ui AgUiThreadController.ts@0.1.11:911-922, the status
// RUN_FINISHED's interrupt outcome leaves); waiting on page tools, react-ag-ui runs them and goes on.
function watchRuns(thread: ThreadRuntime, hooks: { runEnded: (text: string) => void; inputNeeded: () => void }) {
  let wasRunning = thread.getState().isRunning
  return thread.subscribe(() => {
    const { isRunning, messages } = thread.getState()
    const last = messages.at(-1)
    if (wasRunning && !isRunning && last?.role === "assistant") {
      if (last.status?.type === "requires-action" && last.status.reason === "interrupt") hooks.inputNeeded()
      else if (last.status?.type === "complete" || last.status?.type === "incomplete")
        hooks.runEnded(last.content.findLast((p) => p.type === "text")?.text ?? "")
    }
    wasRunning = isRunning
  })
}

// How many views each chat has (useVoiceCall).
const views = new Map<object, number>()

export function VoiceCall({
  credentials,
  variant = "glint",
  className,
  children,
}: {
  credentials: () => Promise<VoiceSessionConfig>
  variant?: PersonaVariant
  className?: string
  // The composer's own actions (dictate, send), shown beside the start button and replaced during a call.
  children?: ReactNode
}) {
  const { start, status } = useVoiceCall(credentials)

  const micMuted = voiceStore((s) => s.micMuted)
  const micDeviceId = voiceStore((s) => s.micDeviceId)
  const [audioMuted, setAudioMuted] = useState(false)
  useEffect(() => {
    if (status === "connected") getVoiceSession()?.setAudioMuted(audioMuted)
  }, [status, audioMuted])

  // ChatGPT's composer while a voice chat is on (ChatGPT desktop webview assets/async/810979.fd67eb8dd1.js:39719-43400):
  // mute microphone, mute voice audio. Its End button and small waveform are VoiceOrb here, with the call's state.
  if (status === "connecting" || status === "connected") {
    const active = status === "connected"
    return (
      <div className={cn("flex shrink-0 items-center gap-1.5", className)} data-slot="voice-call">
        <TooltipIconButton
          aria-pressed={micMuted}
          className="size-7 rounded-full"
          disabled={!active}
          onClick={() => voiceStore.getState().setMicMuted(!micMuted)}
          side="bottom"
          size="icon"
          tooltip={micMuted ? "Unmute microphone" : "Mute microphone"}
          type="button"
          variant="secondary"
        >
          {micMuted ? <MicOffIcon className="size-4" /> : <MicIcon className="size-4" />}
        </TooltipIconButton>
        {/* shadcn.io's Mic Selector: which microphone the call listens on, from the next time it listens. */}
        <MicSelector onValueChange={(id) => voiceStore.getState().setMicDeviceId(id)} value={micDeviceId}>
          <MicSelectorTrigger aria-label="Microphone" className="size-7 rounded-full p-0" size="icon" variant="ghost" />
          <MicSelectorContent align="end" side="top">
            <MicSelectorInput />
            <MicSelectorList>
              <MicSelectorEmpty />
            </MicSelectorList>
          </MicSelectorContent>
        </MicSelector>
        <TooltipIconButton
          aria-pressed={audioMuted}
          className="size-7 rounded-full"
          disabled={!active}
          onClick={() => setAudioMuted((m) => !m)}
          side="bottom"
          size="icon"
          tooltip={audioMuted ? "Unmute voice chat" : "Mute voice chat"}
          type="button"
          variant="secondary"
        >
          {audioMuted ? <VolumeXIcon className="size-4" /> : <Volume2Icon className="size-4" />}
        </TooltipIconButton>
      </div>
    )
  }
  // ChatGPT's start button, beside dictate in the composer's trailing actions (assets/async/442499.5c30651de2.js,
  // "Start voice chat"); its waveform icon is the Persona at rest.
  return (
    <>
    <TooltipIconButton
      className={cn("size-7 rounded-full p-0", className)}
      onClick={start}
      side="bottom"
      size="icon"
      tooltip="Start voice chat"
      type="button"
      variant="ghost"
    >
      <Persona className={cn("size-7", ink)} state="idle" variant={variant} />
    </TooltipIconButton>
    {children}
    </>
  )
}

// The call's moment on Persona's states: who is speaking, else the agent working, else listening (asleep while
// the person's microphone is muted: nothing is heard).
const awaiting = (state: { messages: readonly { status?: { type: string } }[] }) =>
  state.messages.at(-1)?.status?.type === "requires-action"

/** The call's state as this thread sees it: its own call's, else "disconnected", with `elsewhere` when another thread
 *  has the page's call. */
export function useCallState() {
  const { runtime } = useAgent()
  const mine = voiceStore((s) => s.thread?.id === runtime.thread)
  const elsewhere = voiceStore((s) => s.thread !== null && s.thread.id !== runtime.thread)
  const realtimeStatus = voiceStore((s) => s.realtimeStatus)
  const status = mine ? realtimeStatus : "disconnected"
  const mode = voiceStore((s) => (mine ? s.realtimeMode : "idle"))
  const [running, setRunning] = useState(() => runtime.thread.getState().isRunning)
  // The turn waits on the person: an approval card (its last answer requires action).
  const [waiting, setWaiting] = useState(() => awaiting(runtime.thread.getState()))
  useEffect(
    () =>
      runtime.thread.subscribe(() => {
        setRunning(runtime.thread.getState().isRunning)
        setWaiting(awaiting(runtime.thread.getState()))
      }),
    [runtime],
  )
  const micMuted = voiceStore((s) => s.micMuted)
  const state: PersonaState =
    status !== "connected"
      ? "idle"
      : mode === "agent-speaking"
        ? "speaking"
        : running && mode !== "user-speaking"
          ? "thinking"
          : micMuted
            ? "asleep"
            : "listening"
  return { status, state, waiting, elsewhere }
}

// The call's orb and its state word, beside the chat box (the thread's ComposerAside), together as tall as the box
// on one line (a fixed size, so the box keeps its own height; the box's row stays as it is without a call), in the
// call's state, that ends the call when pressed (its ✕ shows on hover, always on touch), or stops the speech while it speaks. Nothing outside a call.
// While it speaks, pressing the orb stops the speech instead, the call going on (Open WebUI's call: "Tap to interrupt",
// CallOverlay.svelte's orb calls stopAllAudio while the assistant speaks), when the session can.
export function VoiceOrb({ variant = "glint", className }: { variant?: PersonaVariant; className?: string }) {
  const { status, state, waiting } = useCallState()
  if (status !== "connecting" && status !== "connected") return null
  const interrupt = state === "speaking" ? getVoiceSession()?.stopSpeaking : undefined
  const label = interrupt ? "Stop speaking" : status === "connected" ? "End voice chat" : "Cancel voice chat"
  const caption =
    status !== "connected"
      ? "Connecting…"
      : interrupt
        ? "Tap to interrupt"
        : waiting && state !== "speaking"
          ? "Waiting for approval" // Open WebUI's call, while its run waits on an approval
          : { speaking: "Speaking", listening: "Listening", thinking: "Working…", idle: "", asleep: "Muted" }[state]
  return (
    <div className={cn("flex w-24 shrink-0 flex-col items-center gap-1", className)} data-slot="voice-orb">
      <button
        aria-label={label}
        className="group relative size-18 rounded-full focus-visible:outline-2 focus-visible:outline-ring"
        onClick={interrupt ? () => interrupt() : () => void stopRealtimeSession()}
        title={label}
        type="button"
      >
        <Persona className={cn("size-full", ink)} state={state} variant={variant} />
        <span
          className={cn(
            "absolute top-0 right-0 flex size-5 items-center justify-center rounded-full bg-destructive text-white opacity-0 shadow transition group-hover:opacity-100 group-focus-visible:opacity-100 [@media(hover:none)]:opacity-100",
            interrupt && "hidden", // pressing it now stops the speech, not the call
          )}
        >
          <XIcon className="size-3" />
        </span>
      </button>
      <span aria-live="polite" className="text-xs font-medium">
        {caption}
      </span>
    </div>
  )
}
