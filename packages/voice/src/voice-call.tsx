// A voice chat on the open thread, in the composer as ChatGPT's: a start button, then the in-call controls. Mount
// inside AgentProvider (it uses the thread's runtime) with a provider's session mounted somewhere on the page.
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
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
import { voiceHooks } from "./hooks"
import { currentCall, getVoiceSession, startRealtimeSession, stopCall, stopRealtimeSession, voiceStore } from "./session"
import type { CallThread, VoiceSessionConfig } from "./types"

// The orb's colour: Persona draws glint, halo, obsidian and command in --persona-ink (the theme's foreground by
// default); the voice's own, so it reads as live against a neutral theme.
const ink = "[--persona-ink:var(--color-indigo-500)] dark:[--persona-ink:var(--color-indigo-400)]"

/** The call as this thread (the AgentProvider it is drawn in) has it: how to start one for it and end it, and its state
 *  as this thread sees it. A page has one call; started here while another thread has it, that call ends first. Draw
 *  it once per thread: it also tells the call of this thread's runs, and ends the call when it goes. */
export function useVoiceCall(credentials: () => Promise<VoiceSessionConfig>) {
  // The open thread by the chat's own key for it (agent-react's threadKey), which a new thread keeps when its first
  // message saves it, and the same provider as the actions below.
  const { runtime, steer, threadKey, threadKeyNow } = useAgent()
  // Read when the words are sent, so a new steer doesn't make a new thread for the call.
  const steerRef = useRef(steer)
  useLayoutEffect(() => {
    steerRef.current = steer
  }, [steer])
  // The voice's tools are the composer's actions: `message` sends as it does (agent-queue.tsx:45-57), into the running
  // turn (ACP steering), else a new turn; `stop` is its Stop (the thread's cancelRun, ACP session/cancel).
  // Words reach the thread only while the call that sent them is still on and its thread still open: a steer refused
  // after the call ended, or another call began, or another thread was opened, sends nothing.
  const thread = useMemo<CallThread>(
    () => ({
      id: runtime.thread,
      send: (text) => {
        const call = currentCall(),
          at = threadKeyNow()
        sendToThread(runtime.thread, (s) => steerRef.current(s), text, () => currentCall() === call && threadKeyNow() === at)
      },
      stop: () => runtime.thread.cancelRun(),
    }),
    [runtime, threadKeyNow],
  )

  // Who shows this thread's call (an orb and a chat window may both): the first tells the call of the thread's runs,
  // and the call ends when the last goes.
  const [me] = useState(() => ({}))
  useEffect(() => {
    const list = showing.get(runtime.thread) ?? []
    showing.set(runtime.thread, [...list, me])
    return () => {
      const left = (showing.get(runtime.thread) ?? []).filter((x) => x !== me)
      if (left.length) showing.set(runtime.thread, left)
      else showing.delete(runtime.thread)
    }
  }, [runtime, me])

  // A run's end, as agent-react watches it (src/index.ts:350-358): isRunning goes false. It stopped for the
  // person when its last message waits on an interrupt (react-ag-ui AgUiThreadController.ts@0.1.11:911-922, the
  // status RUN_FINISHED's interrupt outcome leaves); waiting on page tools, react-ag-ui runs them and goes on.
  useEffect(() => {
    let wasRunning = runtime.thread.getState().isRunning
    return runtime.thread.subscribe(() => {
      const { isRunning, messages } = runtime.thread.getState()
      const last = messages.at(-1)
      // Only this thread's call hears of its runs, and once.
      if (wasRunning && !isRunning && last?.role === "assistant" && ours(runtime.thread) && showing.get(runtime.thread)?.[0] === me) {
        if (last.status?.type === "requires-action" && last.status.reason === "interrupt") voiceHooks.onInputNeeded()
        else if (last.status?.type === "complete" || last.status?.type === "incomplete")
          voiceHooks.onRunEnded(last.content.findLast((p) => p.type === "text")?.text ?? "")
      }
      wasRunning = isRunning
    })
  }, [runtime, me])

  // The call is the thread's it was started on: another thread opened in this chat ends it, as leaving a room ends a
  // call in it.
  const opened = useRef(threadKey)
  useEffect(() => {
    const was = opened.current
    opened.current = threadKey
    if (was !== threadKey && ours(runtime.thread)) void stopRealtimeSession()
  }, [threadKey, runtime])

  // A call outlives nothing that shows it: when the last that shows its thread goes (the thread or page goes), its call
  // ends, as the End button ends it: that call only, never one begun since, and another thread's, or none, is left
  // alone. The end waits a moment, so a remount (StrictMode's) keeps the call; a runtime replaced in place leaves its
  // thread with none showing it, and ends it.
  useEffect(
    () => () => {
      const call = ours(runtime.thread) ? currentCall() : null
      if (call) setTimeout(() => void (!showing.has(runtime.thread) && stopCall(call)))
    },
    [runtime],
  )

  const start = () => void startRealtimeSession(credentials, thread)
  // Ends this thread's call; another thread's is left alone.
  const end = () => void (ours(runtime.thread) && stopRealtimeSession())
  return { start, end, ...useCallState() }
}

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

// The components that show each thread's call, in the order they came (useVoiceCall).
const showing = new Map<object, object[]>()

// Whether the page's call is this thread's.
const ours = (thread: object) => voiceStore.getState().thread?.id === thread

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
