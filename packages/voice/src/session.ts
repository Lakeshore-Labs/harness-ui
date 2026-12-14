// The voice call, held in a module outside the UI and the chat runtime. Port of Happy's
// packages/happy-app/sources/realtime/RealtimeSession.ts@b5acacf (MIT, see NOTICE), minus its paywall, RevenueCat,
// onboarding counters, Modal, TokenStorage and React Native microphone permission (:37-47, :66-130). The page has one
// call, as it has one microphone, and the call is a thread's, as Happy's is a session's (:28, its sessionId).
import { toast } from "sonner"
import { create } from "zustand"
import { toolsFor } from "./client-tools"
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

// The page's session, which takes a call for any thread (a provider's hosted agent, which relays to the call's
// thread), and the sessions of one thread each (DictationVoice's, the thread's own AI). Each is the last registered,
// and one unregistered gives way to the one before it: two parts of a page drawing the same chat's voice (an orb and
// a chat window) each register it, and either may go first.
// Each registration is its own entry, removed by itself alone: the same session registered twice is two.
type Registered = { session: VoiceSession }
const pageSessions: Registered[] = []
const threadSessions = new Map<object, Registered[]>()
const sessionFor = (thread: CallThread) => (threadSessions.get(thread.id)?.at(-1) ?? pageSessions.at(-1))?.session ?? null

// The call: its thread, its session, the prompts waiting for a pause (Happy's pendingPrompts, voiceHooks.ts:12, a
// call's own here, so none outlives it), and whether another start or a stop has taken over from it.
type Call = { thread: CallThread; session: VoiceSession; prompts: string[]; replaced: boolean; started: boolean }
let call: Call | null = null
// The last session's end, which a call starting waits for, whichever call it replaced: a session is not taken again
// before it has let go; but not past ENDING_MS, so a session that never says it has ended doesn't hold every call
// after it.
let ending: Promise<void> = Promise.resolve()
const ENDING_MS = 3000
const ended = (teardown: Promise<void>) => Promise.race([teardown, new Promise<void>((done) => setTimeout(done, ENDING_MS))])

const over = { realtimeStatus: "disconnected", realtimeMode: "idle", thread: null } as const

function handle(c: Call): CallHandle {
  return {
    live: () => call === c,
    status(status) {
      if (call !== c) return
      if (status === "disconnected" || status === "error") {
        call = null
        voiceStore.setState({ ...over, realtimeStatus: status })
      } else voiceStore.setState(status === "connecting" ? { realtimeStatus: status, micMuted: false } : { realtimeStatus: status })
    },
    failed(error) {
      if (call !== c) return
      couldNotStart(error)
      call = null
      voiceStore.setState(over)
    },
    mode(mode) {
      if (call !== c) return
      voiceStore.setState({ realtimeMode: mode })
      if (mode === "idle") flush(c)
    },
    tools: toolsFor(c.thread, () => call === c),
  }
}

// RealtimeSession.ts:28-157, a call for a thread; the credentials are the host's (Happy's fetchVoiceCredentials, :73).
// The new call is the call at once, so a stop or a newer start that comes while it waits takes over from it; the call
// it replaces ends first (one microphone, one call). A call replaced while it starts goes no further.
export async function startRealtimeSession(credentials: () => Promise<VoiceSessionConfig>, thread: CallThread): Promise<string | null> {
  const session = sessionFor(thread)
  if (!session) {
    console.warn("No voice session registered")
    return null
  }
  const before = call
  const c: Call = { thread, session, prompts: [], replaced: false, started: false }
  call = c
  // Show connecting state immediately so the user sees feedback
  voiceStore.setState({ realtimeStatus: "connecting", realtimeMode: "idle", thread, micMuted: false })
  if (before) void end(before)
  await ended(ending)
  if (call !== c) return null
  try {
    const config = await credentials()
    if (call !== c) return null
    c.started = true
    return await session.startSession(config, handle(c))
  } catch (error) {
    if (c.replaced) return null
    couldNotStart(error)
    if (call === c) {
      call = null
      voiceStore.setState(over)
    }
    return null
  }
}

function couldNotStart(error: unknown) {
  console.error("Failed to start realtime session:", error)
  toast.error("Voice chat couldn't start", { description: error instanceof Error ? error.message : String(error) })
}

// Ends a call that has been taken over from: what its session says after is dropped. One whose session was never
// started has nothing to end (and its session may be the one the next call takes); the one before it may still be
// ending, and the next call waits for that too.
function end(c: Call) {
  c.replaced = true
  if (!c.started) return ending
  // A session that throws as it ends is a session that failed to end (then: the throw rejects the promise).
  ending = Promise.resolve()
    .then(() => c.session.endSession())
    .catch((error: unknown) => console.error("Failed to stop realtime session:", error))
  return ending
}

// RealtimeSession.ts:159-174: ends the call on, whichever thread's. What its session says after is dropped.
export async function stopRealtimeSession() {
  const c = call
  if (!c) return
  call = null
  voiceStore.setState(over)
  await ended(end(c))
}

/** Ends the call given (currentCall's token), and only it: a call begun since is left on. */
export async function stopCall(only: object) {
  if (call === only) await stopRealtimeSession()
}

// RealtimeSession.ts:176-189: the page's session, or with a thread's id, that thread's own. Returns what unregisters it.
export function registerVoiceSession(session: VoiceSession, threadId?: object) {
  const list = threadId ? (threadSessions.get(threadId) ?? []) : pageSessions
  if (threadId) threadSessions.set(threadId, list)
  const entry: Registered = { session }
  list.push(entry)
  return () => {
    const at = list.indexOf(entry)
    if (at < 0) return // unregistered already
    list.splice(at, 1)
    if (threadId && !list.length && threadSessions.get(threadId) === list) threadSessions.delete(threadId)
  }
}

/** The call on, as a token to tell it from a later one (stopCall(token), a late send's check). */
export const currentCall = (): object | null => call

/** The call's session while one is on; else the session a call for the thread would take, or with no thread the page's. */
export function getVoiceSession(thread?: CallThread): VoiceSession | null {
  if (call) return call.session
  return thread ? sessionFor(thread) : (pageSessions.at(-1)?.session ?? null)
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
