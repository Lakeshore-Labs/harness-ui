// The voice call, held in a module outside the UI and the chat runtime. Port of Happy's
// packages/happy-app/sources/realtime/RealtimeSession.ts@b5acacf (MIT, see NOTICE), minus its paywall, RevenueCat,
// onboarding counters, Modal, TokenStorage and React Native microphone permission (:37-47, :66-130). The page has one
// call, as it has one microphone, and the call is a thread's, as Happy's is a session's (:28, its sessionId).
import { toast } from "sonner"
import { create } from "zustand"
import { toolsFor } from "./client-tools"
import { voiceHooks } from "./hooks"
import type { CallHandle, CallThread, ConversationMode, ConversationStatus, VoiceSession, VoiceSessionConfig } from "./types"

// The call's status and mode, as Happy's store holds them (sync/storage.ts@b5acacf:308-309, :340-341, :530-531,
// :1206-1225), without the mode's debounce, and the thread it is for. The call's session reports them (CallHandle);
// the UI reads them.
export const voiceStore = create<{
  realtimeStatus: ConversationStatus | "error"
  realtimeMode: ConversationMode
  // The thread the call is for, while one is on.
  thread: CallThread | null
  // The person's microphone muted in the call (not Happy's: ChatGPT's in-call mute); a new call starts unmuted.
  micMuted: boolean
  setMicMuted: (muted: boolean) => void
  // The microphone the call listens on (a deviceId from shadcn.io's Mic Selector); undefined, the browser's default.
  micDeviceId: string | undefined
  setMicDeviceId: (deviceId: string | undefined) => void
}>((set) => ({
  realtimeStatus: "disconnected",
  realtimeMode: "idle",
  thread: null,
  micDeviceId: undefined,
  setMicDeviceId: (deviceId) => {
    call?.session.setInputDevice?.(deviceId)
    set({ micDeviceId: deviceId })
  },
  micMuted: false,
  setMicMuted: (muted) => {
    call?.session.setMicMuted(muted)
    set({ micMuted: muted })
  },
}))

// The sessions a call can take, as Happy registers its one (RealtimeSession.ts:176-182): the page's (a provider's hosted
// agent, which relays to any chat), and one per chat (DictationVoice's, the chat's own AI). Registering replaces the one
// there; unregistering removes it only if it is still the one there.
let pageSession: VoiceSession | null = null
const chatSessions = new Map<object, VoiceSession>()
const sessionFor = (thread: CallThread) => chatSessions.get(thread.id) ?? pageSession

// The call: its thread, its session, the prompts waiting for a pause (Happy's pendingPrompts, voiceHooks.ts:12, a
// call's own here, so none outlives it), whether its session was started (one never started has nothing to end), and
// its AbortController: aborted, the call is over, and what its session says after is dropped. The reason says why: a
// person's stop or a newer call ("stopped"), or the call's own failure.
type Call = { thread: CallThread; session: VoiceSession; prompts: string[]; started: boolean; over: AbortController; unwatch?: () => void }
let call: Call | null = null
// The last session's end, which a call starting waits for: a session is not taken again before it has let go.
let ending: Promise<void> = Promise.resolve()

const ended = { realtimeStatus: "disconnected", realtimeMode: "idle", thread: null } as const
const on = (c: Call) => !c.over.signal.aborted

// Whether c is still on, on the conversation it began on: what any send to its thread is checked against.
const live = (c: Call) => on(c) && (c.thread.open?.() ?? true)

function handle(c: Call): CallHandle {
  return {
    live: () => live(c),
    status(status) {
      if (!on(c)) return
      if (status === "disconnected" || status === "error") {
        end(c, status)
        voiceStore.setState({ ...ended, realtimeStatus: status })
      } else voiceStore.setState(status === "connecting" ? { realtimeStatus: status, micMuted: false } : { realtimeStatus: status })
    },
    failed(error) {
      if (!on(c)) return
      couldNotStart(error)
      end(c, "failed")
      voiceStore.setState(ended)
    },
    mode(mode) {
      if (!on(c)) return
      voiceStore.setState({ realtimeMode: mode })
      if (mode === "idle") flush(c)
    },
    tools: toolsFor(c.thread, () => live(c)),
  }
}

// RealtimeSession.ts:28-157, a call for a thread; the credentials are the host's (Happy's fetchVoiceCredentials, :73).
// One microphone, one call: the call before it ends first. The new call is the call at once, so a stop or a newer
// start that comes while it waits ends it, and it goes no further.
export async function startRealtimeSession(credentials: () => Promise<VoiceSessionConfig>, thread: CallThread): Promise<string | null> {
  const session = sessionFor(thread)
  if (!session) {
    console.warn("No voice session registered")
    toast.error("Voice chat couldn't start", { description: "The voice isn't ready yet. Try again in a moment." })
    return null
  }
  // The new call is the call first, so a start made while the one before ends (from its session's end) replaces it.
  const before = call
  const c: Call = { thread, session, prompts: [], started: false, over: new AbortController() }
  call = c
  // Show connecting state immediately so the user sees feedback
  voiceStore.setState({ realtimeStatus: "connecting", realtimeMode: "idle", thread, micMuted: false })
  if (before) end(before, "stopped")
  await ending
  if (!on(c)) return null
  try {
    const config = await credentials()
    if (!on(c)) return null
    c.started = true
    // What the call hears of its thread's runs, while it is on (Happy's hooks, each for a session, voiceHooks.ts).
    c.unwatch = thread.watch?.({
      runEnded: (text) => live(c) && voiceHooks.onRunEnded(text),
      inputNeeded: () => live(c) && voiceHooks.onInputNeeded(),
    })
    return await session.startSession(config, handle(c))
  } catch (error) {
    if (c.over.signal.reason === "stopped") return null
    couldNotStart(error)
    end(c, "failed")
    if (call === null) voiceStore.setState(ended)
    return null
  }
}

function couldNotStart(error: unknown) {
  console.error("Failed to start realtime session:", error)
  toast.error("Voice chat couldn't start", { description: error instanceof Error ? error.message : String(error) })
}

// RealtimeSession.ts:159-174: the call over, for reason, and its session ended (also when the session said it failed
// or disconnected: ending one already over does nothing, and one that only said so is not left connected).
function end(c: Call, reason: string) {
  if (!on(c)) return
  c.over.abort(reason)
  c.unwatch?.()
  if (call === c) call = null
  if (!c.started) return
  // A session that throws as it ends is one that failed to end (then: the throw rejects the promise).
  ending = Promise.resolve()
    .then(() => c.session.endSession())
    .catch((error: unknown) => console.error("Failed to stop realtime session:", error))
}

/** Ends the call on, whichever thread's. */
export function stopRealtimeSession() {
  if (!call) return
  end(call, "stopped")
  voiceStore.setState(ended)
}

/** Registers the page's session, or with a chat (its thread runtime), that chat's own. Returns what unregisters it. */
export function registerVoiceSession(session: VoiceSession, chat?: object) {
  if (chat) chatSessions.set(chat, session)
  else pageSession = session
  return () => {
    if (chat && chatSessions.get(chat) === session) chatSessions.delete(chat)
    else if (!chat && pageSession === session) pageSession = null
  }
}

/** The call's session while one is on; else the session a call for the thread would take, or with no thread the page's. */
export function getVoiceSession(thread?: CallThread): VoiceSession | null {
  if (call) return call.session
  return thread ? sessionFor(thread) : pageSession
}

// What the call hears of its thread, by Happy's two channels (voiceHooks.ts@b5acacf:15-98): context, always at once;
// a prompt, which triggers an answer, held while anyone speaks and sent at the next pause. Only to a connected call.
const connected = (c: Call | null): c is Call => c !== null && voiceStore.getState().realtimeStatus === "connected"

export function sendContext(update: string) {
  if (connected(call)) call.session.sendContextualUpdate(update)
}

export function sendPrompt(update: string) {
  if (!connected(call)) return
  if (voiceStore.getState().realtimeMode === "idle") call.session.sendTextMessage(update)
  else call.prompts.push(update)
}

function flush(c: Call) {
  if (!c.prompts.length || !connected(c)) return
  const batched = c.prompts.join("\n\n")
  c.prompts = []
  c.session.sendTextMessage(batched)
}
