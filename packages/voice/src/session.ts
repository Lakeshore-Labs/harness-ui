// The voice session, held in a module outside the UI and the chat runtime. Port of Happy's
// packages/happy-app/sources/realtime/RealtimeSession.ts@b5acacf (MIT, see NOTICE), minus its paywall, RevenueCat,
// onboarding counters, Modal, TokenStorage and React Native microphone permission (:37-47, :66-130).
import { toast } from "sonner"
import { create } from "zustand"
import type { ConversationMode, ConversationStatus, VoiceSession, VoiceSessionConfig } from "./types"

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
}>((set) => ({
  realtimeStatus: "disconnected",
  realtimeMode: "idle",
  setRealtimeStatus: (status) => set(status === "connecting" ? { realtimeStatus: status, micMuted: false } : { realtimeStatus: status }),
  setRealtimeMode: (mode) => set({ realtimeMode: mode }),
  micDeviceId: undefined,
  setMicDeviceId: (deviceId) => set({ micDeviceId: deviceId }),
  micMuted: false,
  setMicMuted: (muted) => {
    voiceSession?.setMicMuted(muted)
    set({ micMuted: muted })
  },
}))

let voiceSession: VoiceSession | null = null
let voiceSessionStarted = false

// RealtimeSession.ts:28-157; the credentials are the host's (Happy's fetchVoiceCredentials, :73).
export async function startRealtimeSession(credentials: () => Promise<VoiceSessionConfig>): Promise<string | null> {
  if (!voiceSession) {
    console.warn("No voice session registered")
    return null
  }

  // Show connecting state immediately so the user sees feedback
  voiceStore.getState().setRealtimeStatus("connecting")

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

// RealtimeSession.ts:176-189
export function registerVoiceSession(session: VoiceSession) {
  if (voiceSession) {
    console.warn("Voice session already registered, replacing with new one")
  }
  voiceSession = session
}

export function isVoiceSessionStarted(): boolean {
  return voiceSessionStarted
}

export function getVoiceSession(): VoiceSession | null {
  return voiceSession
}
