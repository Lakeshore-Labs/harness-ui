// The ElevenLabs VoiceSession. Port of Happy's packages/happy-app/sources/realtime/RealtimeVoiceSession.web.tsx@b5acacf
// (MIT, see NOTICE) to @elevenlabs/react 1.x, whose useConversation "Must be used within a ConversationProvider"
// (dist/conversation/useConversation.js@1.23.1:20) and whose startSession returns nothing. Without Happy's
// language preference. The call runs on the agent the host's token names, with that agent's own prompt; a config's
// systemPrompt replaces it for the call (the agent must allow the prompt override).
import { useLayoutEffect, useRef } from "react"
import { ConversationProvider, useConversation } from "@elevenlabs/react"
import { clientTools, registerVoiceSession, voiceStore, type VoiceSession, type VoiceSessionConfig } from "@harness-ui/voice"

// Static reference to the conversation hook instance
let conversationInstance: ReturnType<typeof useConversation> | null = null

// VAD state for user speech detection
const VAD_THRESHOLD = 0.5
const VAD_SILENCE_MS = 300
let vadSilenceTimer: ReturnType<typeof setTimeout> | null = null
let agentIsSpeaking = false

// Global voice session implementation (:18-110)
class RealtimeVoiceSessionImpl implements VoiceSession {
  async startSession(config: VoiceSessionConfig): Promise<string | null> {
    if (!conversationInstance) {
      console.warn("Realtime voice session not initialized - conversationInstance is null")
      throw new Error("Realtime voice session not initialized")
    }

    try {
      voiceStore.getState().setRealtimeStatus("connecting")

      // Request microphone permission first
      try {
        await navigator.mediaDevices.getUserMedia({ audio: true })
      } catch (error) {
        console.error("Failed to get microphone permission:", error)
        voiceStore.getState().setRealtimeStatus("error")
        throw error
      }

      if (!config.conversationToken && !config.agentId) {
        throw new Error("No conversationToken or agentId provided")
      }

      const overrides = config.systemPrompt ? { agent: { prompt: { prompt: config.systemPrompt } } } : undefined
      // conversationToken (WebRTC JWT from server) or agentId (bypass mode); WebRTC as the token selects it in
      // @elevenlabs/client 1.37.1 (dist/utils/ConnectionFactory.js:26-28), said outright.
      conversationInstance.startSession(
        config.conversationToken
          ? { conversationToken: config.conversationToken, connectionType: "webrtc", overrides }
          : { agentId: config.agentId!, connectionType: "webrtc", overrides },
      )
      return null
    } catch (error) {
      console.error("Failed to start realtime session:", error)
      voiceStore.getState().setRealtimeStatus("error")
      throw error
    }
  }

  async endSession(): Promise<void> {
    if (!conversationInstance) {
      voiceStore.getState().setRealtimeStatus("disconnected")
      return
    }

    try {
      conversationInstance.endSession()
    } catch (error) {
      console.error("Failed to end realtime session:", error)
    } finally {
      voiceStore.getState().setRealtimeStatus("disconnected")
    }
  }

  sendTextMessage(message: string): void {
    if (!conversationInstance) {
      console.warn("Realtime voice session not initialized")
      return
    }

    conversationInstance.sendUserMessage(message)
  }

  sendContextualUpdate(update: string): void {
    if (!conversationInstance) {
      console.warn("Realtime voice session not initialized")
      return
    }

    conversationInstance.sendContextualUpdate(update)
  }

  // assistant-ui's ElevenLabs example (elevenlabs-voice-adapter.ts@8227544:28-31)
  getVolume(): number {
    return conversationInstance ? Math.max(conversationInstance.getInputVolume(), conversationInstance.getOutputVolume()) : 0
  }

  // @elevenlabs/react 1.23.1's own (dist/conversation/useConversation.d.ts:23,36).
  setMicMuted(muted: boolean): void {
    conversationInstance?.setMuted(muted)
  }

  setAudioMuted(muted: boolean): void {
    conversationInstance?.setVolume({ volume: muted ? 0 : 1 })
  }
}

// :112-209
function RealtimeVoiceSession() {
  const conversation = useConversation({
    clientTools,
    onConnect: () => {
      console.log("Realtime session connected")
      voiceStore.getState().setRealtimeStatus("connected")
      voiceStore.getState().setRealtimeMode("idle")
    },
    onDisconnect: () => {
      console.log("Realtime session disconnected")
      voiceStore.getState().setRealtimeStatus("disconnected")
      voiceStore.getState().setRealtimeMode("idle")
    },
    onMessage: (data) => {
      console.log("Realtime message:", data)
    },
    onError: (error) => {
      // Log but don't block app - voice features will be unavailable
      console.warn("Realtime voice not available:", error)
      voiceStore.getState().setRealtimeStatus("disconnected")
      voiceStore.getState().setRealtimeMode("idle")
    },
    onModeChange: (data) => {
      agentIsSpeaking = data.mode === "speaking"
      voiceStore.getState().setRealtimeMode(agentIsSpeaking ? "agent-speaking" : "idle")
    },
    onVadScore: (data) => {
      const { vadScore } = data
      if (agentIsSpeaking) return

      if (vadScore > VAD_THRESHOLD) {
        if (vadSilenceTimer) {
          clearTimeout(vadSilenceTimer)
          vadSilenceTimer = null
        }
        voiceStore.getState().setRealtimeMode("user-speaking")
      } else {
        if (!vadSilenceTimer) {
          vadSilenceTimer = setTimeout(() => {
            vadSilenceTimer = null
            if (!agentIsSpeaking) {
              voiceStore.getState().setRealtimeMode("idle")
            }
          }, VAD_SILENCE_MS)
        }
      }
    },
  })

  const hasRegistered = useRef(false)

  // A layout effect, not Happy's passive one: it runs in the commit that renders a VoiceCall beside it, so a
  // click can't come first and find no session ("No voice session registered"), as agent-react registers its
  // runtime (packages/agent-react/src/index.ts:314).
  useLayoutEffect(() => {
    // Store the conversation instance globally
    conversationInstance = conversation

    // Register the voice session once
    if (!hasRegistered.current) {
      registerVoiceSession(new RealtimeVoiceSessionImpl())
      hasRegistered.current = true
    }

    return () => {
      // Clean up on unmount
      conversationInstance = null
    }
  }, [conversation])

  // This component doesn't render anything visible
  return null
}

/** Mount once on the page: registers the ElevenLabs voice session that VoiceCall starts. */
export function ElevenLabsVoice() {
  return (
    <ConversationProvider>
      <RealtimeVoiceSession />
    </ConversationProvider>
  )
}
