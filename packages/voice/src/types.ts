// The provider seam: Happy's VoiceSession, packages/happy-app/sources/realtime/types.ts@b5acacf:1-19 (MIT, see
// NOTICE). The config keeps the fields a one-thread call uses (sessionId, initialContext, firstMessage and userId
// were Happy's sessions, context and users).
export interface VoiceSessionConfig {
  systemPrompt?: string
  conversationToken?: string
  agentId?: string
}

export interface VoiceSession {
  startSession(config: VoiceSessionConfig): Promise<string | null>
  endSession(): Promise<void>
  sendTextMessage(message: string): void
  sendContextualUpdate(update: string): void
  // 0 to 1, for VoiceConversation's amplitude: not Happy's. assistant-ui's ElevenLabs example takes the louder of
  // the SDK's input and output volume (examples/with-elevenlabs-conversational/lib/elevenlabs-voice-adapter.ts@8227544:28-31).
  getVolume(): number
  // The in-call mute controls ChatGPT's composer has (microphone, and the voice's audio): not Happy's.
  setMicMuted(muted: boolean): void
  setAudioMuted(muted: boolean): void
  // Stops what is being said, the call going on: Open WebUI's call's tap to interrupt (CallOverlay.svelte stopAllAudio
  // from the orb while the assistant speaks). Not Happy's; a session without it ends the call when the orb is pressed.
  stopSpeaking?(): void
}

// A dictation session that can stop taking new speech for a while (ElevenLabsScribeAdapter's): a hands-free call
// pauses it while the answer plays, so speech that begins then isn't sent; speech already under way finishes. Not
// assistant-ui's (its DictationAdapter.Session has no pause); a session without it is listened to throughout.
export type PausableDictation = { pause?(paused: boolean): void }

export type ConversationStatus = "disconnected" | "connecting" | "connected"
export type ConversationMode = "idle" | "agent-speaking" | "user-speaking"
