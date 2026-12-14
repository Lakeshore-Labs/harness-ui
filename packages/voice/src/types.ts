// The provider seam: Happy's VoiceSession, packages/happy-app/sources/realtime/types.ts@b5acacf:1-19 (MIT, see
// NOTICE). The config keeps the fields a one-thread call uses (sessionId, initialContext, firstMessage and userId
// were Happy's sessions, context and users).
export interface VoiceSessionConfig {
  systemPrompt?: string
  conversationToken?: string
  agentId?: string
}

// One call, as its session reports on it (not Happy's: Happy's session wrote its store, and had one call). What a
// replaced call's session says is dropped, so a session's late teardown never reaches the call after it.
export interface CallHandle {
  // Whether the call is still on and still this one: a session checks it after anything it awaits (a microphone
  // permission), and goes no further once it is not.
  live(): boolean
  status(status: ConversationStatus | "error"): void
  // The call could not connect, after its start returned (a provider's connection refused): it ends, and the person
  // is told, as for a start that throws.
  failed(error: unknown): void
  mode(mode: ConversationMode): void
  // The voice agent's tools, for the call's thread (a provider's hosted agent calls them).
  tools: { message(parameters: unknown): Promise<string>; stop(): Promise<string> }
}

export interface VoiceSession {
  startSession(config: VoiceSessionConfig, call: CallHandle): Promise<string | null>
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

// The thread a call is for: Happy's call is for a session (its tools take a sessionId, realtimeClientTools.ts@b5acacf:20-44);
// here a thread, by an id that names it (its runtime), and its composer's actions, which the voice agent's tools use.
export type CallThread = {
  id: object
  // Sends the person's words, as the composer sends them: into the running turn, else a new one.
  send: (text: string) => void
  // The composer's Stop.
  stop: () => void
}

export type ConversationStatus = "disconnected" | "connecting" | "connected"
export type ConversationMode = "idle" | "agent-speaking" | "user-speaking"
