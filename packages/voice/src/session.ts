// The voice session, held in a module outside the UI and the chat runtime. Port of Happy's
// packages/happy-app/sources/realtime/RealtimeSession.ts@b5acacf (MIT, see NOTICE), minus its paywall, RevenueCat,
// onboarding counters, Modal, TokenStorage and React Native microphone permission (:37-47, :66-130).
import { toast } from "sonner"
import { create } from "zustand"
import type { CallThread, ConversationMode, ConversationStatus, VoiceSession, VoiceSessionConfig } from "./types"

// The call's status and mode, as Happy's store holds them (sync/storage.ts@b5acacf:308-309, :340-341, :530-531,
// :1206-1225), without the mode's debounce. The provider sets them; the UI and the news queue read them.
export const voiceStore = create<{
  realtimeStatus: ConversationStatus | "error"
  realtimeMode: ConversationMode
  setRealtimeStatus: (status: ConversationStatus | "error") => void
  setRealtimeMode: (mode: ConversationMode) => void
  // The person's microphone muted in the call (not Happy's: ChatGPT's in-call mute); a new call starts unmuted.
  micMuted: boolean
  setMicMuted: (muted: boolean) => void
  // The microphone the call listens on (a deviceId from shadcn.io's Mic Selector); undefined, the browser's default.
  micDeviceId: string | undefined
  setMicDeviceId: (deviceId: string | undefined) => void
  // The thread the call belongs to, as Happy's call belongs to a session (RealtimeSession.ts@b5acacf:28, its
  // sessionId): set when it starts, gone when it ends. The page has one microphone, so one call.
  thread: CallThread | null
}>((set) => ({
  realtimeStatus: "disconnected",
  realtimeMode: "idle",
  thread: null,
  setRealtimeStatus: (status) =>
    set(
      status === "connecting"
        ? { realtimeStatus: status, micMuted: false }
        : status === "connected"
          ? { realtimeStatus: status }
          : { realtimeStatus: status, thread: null },
    ),
  setRealtimeMode: (mode) => set({ realtimeMode: mode }),
  micDeviceId: undefined,
  setMicDeviceId: (deviceId) => set({ micDeviceId: deviceId }),
  micMuted: false,
  setMicMuted: (muted) => {
    getVoiceSession()?.setMicMuted(muted)
    set({ micMuted: muted })
  },
}))

// The page's session, which takes a call for any thread (a provider's hosted agent, which relays to whichever thread
// the call is for), and the sessions of one thread each (DictationVoice's, the thread's own AI).
let pageSession: VoiceSession | null = null
const threadSessions = new Map<object, VoiceSession>()
let callSession: VoiceSession | null = null // the call's, while one is on
let voiceSessionStarted = false

const sessionFor = (thread: CallThread) => threadSessions.get(thread.id) ?? pageSession

// RealtimeSession.ts:28-157, a call for a thread (Happy's for a session, :28); the credentials are the host's (Happy's
// fetchVoiceCredentials, :73). A call on for another thread is ended first: one microphone, one call.
export async function startRealtimeSession(credentials: () => Promise<VoiceSessionConfig>, thread: CallThread): Promise<string | null> {
  const voiceSession = sessionFor(thread)
  if (!voiceSession) {
    console.warn("No voice session registered")
    return null
  }
  const current = voiceStore.getState()
  if (current.thread && current.thread.id !== thread.id && current.realtimeStatus !== "disconnected") await stopRealtimeSession()

  callSession = voiceSession
  // Show connecting state immediately so the user sees feedback
  voiceStore.getState().setRealtimeStatus("connecting")
  voiceStore.setState({ thread })

  try {
    const conversationId = await voiceSession.startSession(await credentials())
    voiceSessionStarted = true
    return conversationId
  } catch (error) {
    console.error("Failed to start realtime session:", error)
    toast.error("Voice chat couldn't start", { description: error instanceof Error ? error.message : String(error) })
    voiceStore.getState().setRealtimeStatus("disconnected")
    voiceSessionStarted = false
    return null
  }
}

// RealtimeSession.ts:159-174
export async function stopRealtimeSession() {
  const voiceSession = callSession
  if (!voiceSession) {
    return
  }

  try {
    await voiceSession.endSession()
  } catch (error) {
    console.error("Failed to stop realtime session:", error)
  } finally {
    voiceSessionStarted = false
  }
}

// RealtimeSession.ts:176-189: the page's session, or with a thread's id, that thread's own. Returns what unregisters it.
export function registerVoiceSession(session: VoiceSession, threadId?: object) {
  if (threadId) {
    threadSessions.set(threadId, session)
    return () => void (threadSessions.get(threadId) === session && threadSessions.delete(threadId))
  }
  if (pageSession) {
    console.warn("Voice session already registered, replacing with new one")
  }
  pageSession = session
  return () => void (pageSession === session && (pageSession = null))
}

export function isVoiceSessionStarted(): boolean {
  return voiceSessionStarted
}

/** The call's session while one is on; else the session a call for the thread would take, or with no thread the page's. */
export function getVoiceSession(thread?: CallThread): VoiceSession | null {
  if (callSession && voiceStore.getState().thread) return callSession
  return thread ? sessionFor(thread) : pageSession
}
