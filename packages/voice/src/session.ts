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
  setMicDeviceId: (deviceId) => set({ micDeviceId: deviceId }),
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
// whether a stop or a newer call ended it (what its start says after is dropped).
type Call = { thread: CallThread; session: VoiceSession; prompts: string[]; started: boolean; ended: boolean; unwatch?: () => void }
let call: Call | null = null
// The last session's end, which a call starting waits for: a session is not taken again before it has let go, whichever
// call it ended for.
let ending: Promise<void> = Promise.resolve()

const over = { realtimeStatus: "disconnected", realtimeMode: "idle", thread: null } as const

// Whether c is still the call, on the conversation it began on: what any send to its thread is checked against.
const live = (c: Call) => call === c && (c.thread.open?.() ?? true)

function handle(c: Call): CallHandle {
  return {
    live: () => live(c),
    status(status) {
      if (call !== c) return
      if (status === "disconnected" || status === "error") {
        finish(c)
        voiceStore.setState({ ...over, realtimeStatus: status })
      } else voiceStore.setState(status === "connecting" ? { realtimeStatus: status, micMuted: false } : { realtimeStatus: status })
    },
    failed(error) {
      if (call !== c) return
      couldNotStart(error)
      finish(c)
      voiceStore.setState(over)
    },
    mode(mode) {
      if (call !== c) return
      voiceStore.setState({ realtimeMode: mode })
      if (mode === "idle") flush(c)
    },
    tools: toolsFor(c.thread, () => live(c)),
  }
}

// The call over: no longer the call, and no longer told of its thread's runs.
function finish(c: Call) {
  if (call === c) call = null
  c.unwatch?.()
}

// RealtimeSession.ts:28-157, a call for a thread; the credentials are the host's (Happy's fetchVoiceCredentials, :73).
// One microphone, one call: the call before it ends first. The new call is the call at once, so a stop or a newer
// start that comes while it waits takes over from it, and it goes no further.
export async function startRealtimeSession(credentials: () => Promise<VoiceSessionConfig>, thread: CallThread): Promise<string | null> {
  const session = sessionFor(thread)
  if (!session) {
    console.warn("No voice session registered")
    return null
  }
  const before = call
  const c: Call = { thread, session, prompts: [], started: false, ended: false }
  call = c
  // Show connecting state immediately so the user sees feedback
  voiceStore.setState({ realtimeStatus: "connecting", realtimeMode: "idle", thread, micMuted: false })
  if (before) void end(before)
  await ending
  if (call !== c) return null
  try {
    const config = await credentials()
    if (call !== c) return null
    c.started = true
    // What the call hears of its thread's runs, while it is the call (Happy's hooks, each for a session, voiceHooks.ts).
    c.unwatch = thread.watch?.({
      runEnded: (text) => live(c) && voiceHooks.onRunEnded(text),
      inputNeeded: () => live(c) && voiceHooks.onInputNeeded(),
    })
    return await session.startSession(config, handle(c))
  } catch (error) {
    if (c.ended) return null
    couldNotStart(error)
    finish(c)
    voiceStore.setState(over)
    return null
  }
}

function couldNotStart(error: unknown) {
  console.error("Failed to start realtime session:", error)
  toast.error("Voice chat couldn't start", { description: error instanceof Error ? error.message : String(error) })
}

// RealtimeSession.ts:159-174: its session ended; what it says after is dropped (its handle checks it is the call).
function end(c: Call) {
  c.ended = true
  finish(c)
  if (c.started)
    ending = Promise.resolve()
      .then(() => c.session.endSession())
      .catch((error: unknown) => console.error("Failed to stop realtime session:", error))
  return ending
}

/** Ends the call on, whichever thread's. */
export async function stopRealtimeSession() {
  const c = call
  if (!c) return
  voiceStore.setState(over)
  await end(c)
}

/** Ends the call given (currentCall's token), and only it: a call begun since is left on. */
export async function stopCall(only: object) {
  if (call === only) await stopRealtimeSession()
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

/** The call on, as a token to tell it from a later one (stopCall(token), a late send's check). */
export const currentCall = (): object | null => call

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
