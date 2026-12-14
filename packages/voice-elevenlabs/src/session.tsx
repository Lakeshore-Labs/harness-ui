// The ElevenLabs VoiceSession. Port of Happy's packages/happy-app/sources/realtime/RealtimeVoiceSession.web.tsx@b5acacf
// (MIT, see NOTICE) to @elevenlabs/react 1.x, whose useConversation "Must be used within a ConversationProvider"
// (dist/conversation/useConversation.js@1.23.1:20) and whose startSession returns nothing. Without Happy's
// language preference. The call runs on the agent the host's token names, with that agent's own prompt; a config's
// systemPrompt replaces it for the call (the agent must allow the prompt override).
import { useLayoutEffect, useRef } from "react"
import { ConversationProvider, useConversation } from "@elevenlabs/react"
import { type CallHandle, registerVoiceSession, type VoiceSession, type VoiceSessionConfig, voiceStore } from "@harness-ui/voice"


// VAD state for user speech detection
const VAD_THRESHOLD = 0.5
const VAD_SILENCE_MS = 300

// The page's voice session (:18-110), which takes a call for any thread. Each call's callbacks are given with its
// start, not to the hook (Happy's): @elevenlabs/react drops a start's callbacks once a newer start begins
// (dist/conversation/ConversationProvider.js@1.23.1:61-75), so a call ended late never reports into the next.
class RealtimeVoiceSessionImpl implements VoiceSession {
  // This session's own conversation (its ElevenLabsVoice's useConversation): two drawn on a page are two sessions.
  conversation: ReturnType<typeof useConversation> | null = null

  async startSession(config: VoiceSessionConfig, call: CallHandle): Promise<string | null> {
    if (!this.conversation) {
      console.warn("Realtime voice session not initialized - this.conversation is null")
      throw new Error("Realtime voice session not initialized")
    }

    call.status("connecting")

    // Request microphone permission first
    try {
      // Asked only for the permission: the SDK opens its own stream, so this one is let go at once.
      const permission = await navigator.mediaDevices.getUserMedia({ audio: true })
      for (const track of permission.getTracks()) track.stop()
    } catch (error) {
      console.error("Failed to get microphone permission:", error)
      call.status("error")
      throw error
    }
    // Stopped or replaced while the person was asked for the microphone: no conversation for it.
    if (!call.live()) return null

    if (!config.conversationToken && !config.agentId) {
      call.status("error")
      throw new Error("No conversationToken or agentId provided")
    }

    // The call's chosen microphone (the Mic Selector's), which the SDK's WebRTC connection publishes
    // (@elevenlabs/client VoiceSessionSetup.js:38, WebRTCConnection.js:252).
    const inputDeviceId = voiceStore.getState().micDeviceId

    // The mode: the agent speaking, as the SDK says, else the person, by the VAD score (:156-176).
    let agentIsSpeaking = false
    let connected = false
    let vadSilenceTimer: ReturnType<typeof setTimeout> | null = null
    const callbacks = {
      clientTools: call.tools,
      // The SDK's own status: "disconnecting" is still the call. An error it reports with the connection still open
      // (BaseConversation.js@1.37.1:430) is logged; the call ends when the SDK says it disconnected.
      // A disconnect before it ever connected is the start failing (a refused token, a refused connection): the SDK
      // says so before or after its error, so either one tells the call (CallHandle.failed, once: then the call is over).
      onStatusChange: ({ status }: { status: string }) => {
        this.live = status === "connected"
        if (status === "connected") {
          connected = true
          // Another microphone chosen while it connected: made now.
          const now = voiceStore.getState().micDeviceId
          if (now !== inputDeviceId) this.setInputDevice(now)
        }
        if (status === "disconnected" && !connected) return call.failed(new Error("The voice agent couldn't connect."))
        if (status === "connecting" || status === "connected" || status === "disconnected") call.status(status)
        if (status === "disconnected" && vadSilenceTimer) clearTimeout(vadSilenceTimer)
      },
      // Before it connects, an error is the start failing (the SDK reports a refused connection so, then disconnects):
      // the call says so. After, it is logged, the call going on until the SDK says it disconnected.
      onError: (message: string) => (connected ? console.warn("Realtime voice:", message) : call.failed(new Error(message))),
      onModeChange: ({ mode }: { mode: string }) => {
        agentIsSpeaking = mode === "speaking"
        call.mode(agentIsSpeaking ? "agent-speaking" : "idle")
      },
      onVadScore: ({ vadScore }: { vadScore: number }) => {
        if (agentIsSpeaking) return
        if (vadScore > VAD_THRESHOLD) {
          if (vadSilenceTimer) {
            clearTimeout(vadSilenceTimer)
            vadSilenceTimer = null
          }
          call.mode("user-speaking")
        } else if (!vadSilenceTimer) {
          vadSilenceTimer = setTimeout(() => {
            vadSilenceTimer = null
            if (!agentIsSpeaking) call.mode("idle")
          }, VAD_SILENCE_MS)
        }
      },
    }
    const overrides = config.systemPrompt ? { agent: { prompt: { prompt: config.systemPrompt } } } : undefined
    // conversationToken (WebRTC JWT from server) or agentId (bypass mode); WebRTC as the token selects it in
    // @elevenlabs/client 1.37.1 (dist/utils/ConnectionFactory.js:26-28), said outright.
    this.conversation.startSession(
      config.conversationToken
        ? { conversationToken: config.conversationToken, connectionType: "webrtc", overrides, inputDeviceId, ...callbacks }
        : { agentId: config.agentId!, connectionType: "webrtc", overrides, inputDeviceId, ...callbacks },
    )
    return null
  }

  async endSession(): Promise<void> {
    try {
      this.conversation?.endSession()
    } catch (error) {
      console.error("Failed to end realtime session:", error)
    }
  }

  // The SDK lets its conversation go before it says it disconnected (ConversationProvider.js@1.23.1:119), and throws
  // "No active conversation" for anything sent then; what is sent while the call ends is let go.
  sendTextMessage(message: string): void {
    try {
      this.conversation?.sendUserMessage(message)
    } catch (error) {
      console.warn("Realtime voice: not sent as the call ends:", error)
    }
  }

  sendContextualUpdate(update: string): void {
    try {
      this.conversation?.sendContextualUpdate(update)
    } catch (error) {
      console.warn("Realtime voice: not sent as the call ends:", error)
    }
  }

  // assistant-ui's ElevenLabs example (elevenlabs-voice-adapter.ts@8227544:28-31)
  getVolume(): number {
    return this.conversation ? Math.max(this.conversation.getInputVolume(), this.conversation.getOutputVolume()) : 0
  }

  // Another microphone during the call: the SDK's changeInputDevice, which over WebRTC changes the device alone
  // (@elevenlabs/client WebRTCConnection.js:78-91).
  // Changes go one after another, and only the latest chosen is made: the microphone published is the one shown.
  // Before the call connects, nothing is changed; it is made when it connects (onStatusChange).
  private live = false
  private changes: Promise<void> = Promise.resolve()
  setInputDevice(deviceId: string | undefined): void {
    this.changes = this.changes.then(async () => {
      const latest = voiceStore.getState().micDeviceId
      if (!this.live || !latest || latest !== deviceId) return // the browser's default is kept until the next call
      await this.conversation?.changeInputDevice({ inputDeviceId: latest }).catch((error: unknown) => {
        console.warn("Realtime voice: the microphone wasn't changed:", error)
      })
    })
  }

  // @elevenlabs/react 1.23.1's own (dist/conversation/useConversation.d.ts:23,36).
  setMicMuted(muted: boolean): void {
    try {
      this.conversation?.setMuted(muted)
    } catch (error) {
      console.warn("Realtime voice: not muted as the call ends:", error)
    }
  }

  setAudioMuted(muted: boolean): void {
    try {
      this.conversation?.setVolume({ volume: muted ? 0 : 1 })
    } catch (error) {
      console.warn("Realtime voice: not muted as the call ends:", error)
    }
  }
}

// :112-209
function RealtimeVoiceSession() {
  // useConversation gives a new object each render: the latest is the one used, and the session is registered once.
  const conversation = useConversation()
  const session = useRef<RealtimeVoiceSessionImpl | null>(null)
  useLayoutEffect(() => {
    session.current ??= new RealtimeVoiceSessionImpl()
    session.current.conversation = conversation
  }, [conversation])

  // A layout effect, not Happy's passive one: it runs in the commit that renders a VoiceCall beside it, so a
  // click can't come first and find no session ("No voice session registered"), as agent-react registers its
  // runtime (packages/agent-react/src/index.ts:314). Unregistered when it goes.
  useLayoutEffect(() => {
    const own = (session.current ??= new RealtimeVoiceSessionImpl())
    const unregister = registerVoiceSession(own)
    return () => {
      unregister()
      own.conversation = null
    }
  }, [])

  // This component doesn't render anything visible
  return null
}

/** Mount once on the page: registers the ElevenLabs voice session that VoiceCall starts, for a call on any thread. */
export function ElevenLabsVoice() {
  return (
    <ConversationProvider>
      <RealtimeVoiceSession />
    </ConversationProvider>
  )
}
