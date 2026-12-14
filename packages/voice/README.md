# Voice (`@harness-ui/voice` and `@harness-ui/voice-elevenlabs`)

`@harness-ui/voice` defines the call loop with no provider named; `@harness-ui/voice-elevenlabs`
provides the ElevenLabs adapters and session.

With an ElevenLabs key (`-elevenlabs-key-env`, `ELEVENLABS_API_KEY` by default in
[examples/host](../../examples/host/README.md)), people can talk to a thread in two ways:

## 1. Dictation & TTS through the chat's own AI (`DictationVoice`, default)

Follows Open WebUI's call loop:

- Your words show in the composer as you speak (ElevenLabs Scribe, through the host's
  `POST /voice/scribe-token`) and are sent at each pause, steered into the turn if one is running.
- The answer's prose, up to its first list or table, is read aloud a sentence at a time as it
  streams (`POST /voice/speech`, the `-elevenlabs-voice`); press the orb to stop it.
- Only speech reaches ElevenLabs, which bills the audio it's sent, silence included: Silero VAD
  (`@ricky0123/vad-web`) finds speech in the browser. The VAD model, `onnxruntime`'s WebAssembly
  and ElevenLabs' player worklet are copied into the web build (`apps/web/vite.config.ts`), so the
  binaries serve them; an app passes their paths to the adapters (`vadAssetPath`, `onnxWasmPath`,
  `workletUrl`).
- Errors are toasts: mount shadcn's `<Toaster />` (`@harness-ui/ui/components/sonner`) once, as the
  demo does.

Options on `DictationVoice`:
- `interruption`: speech heard while the answer plays stops it (off by default, and then new speech
  isn't even sent while it plays).
- `maxSentences`: the most sentences read of one answer (the demo uses `3`).
- Scribe adapter `maxFailures`: ends the call after that many failed connections in a row (`3`).

What the agent is told during a call is the host's. The page says only that a call is on: `voiceStore`'s
`realtimeStatus` is `"connected"` while one is, in both voice modes, and the demo adds it to each run's context
(`AgentProvider`'s `getRunContext`: `{ description: "Voice call", value: "on" }`, which the agent reads as
"Voice call: on"). The backend says what that means for the answer: in its system prompt (`-system`,
`-system-file`), or by adding its own text to that run's context in its handler.

## 2. ElevenLabs hosted voice agent (`?voice=agent`)

With `-elevenlabs-agent <id>`, ElevenLabs' hosted agent talks and relays to the chat. The host's
`GET /voice/token` returns ElevenLabs' conversation token for that agent. This is a port of
[Happy](https://github.com/slopus/happy)'s (MIT): its settings, `turn_timeout` and the `message` tool are from
Happy's `docs/agent-voice-call.md@7b5683b70`, and its prompt follows OpenAI's chat-supervisor pattern
(`openai/openai-realtime-agents@94c9e9116`, `src/app/agentConfigs/chatSupervisor`): one assistant that hands the work
to the harness. The agent is kept as ElevenLabs' CLI keeps one (`@elevenlabs/cli`, "Agents as Code"): `agents.json`,
`agent_configs/harness-ui-voice.json`, `tools.json` and `tool_configs/` in `packages/voice-elevenlabs`.
`pnpm --filter @harness-ui/voice-elevenlabs agents push` sends them to ElevenLabs, and `agents pull` takes what is
there. The key (`ELEVENLABS_API_KEY`) needs ElevenLabs' `convai_write` permission. It speaks in Matilda's voice, as
appbox does.

## Wiring it into the UI

The demo page shows the call in the composer, laid out like ChatGPT's:
- `VoiceCall` in the thread's `ComposerVoice` slot (the start button, then the mute buttons)
- `VoiceOrb` in `ComposerAside` (the Persona orb beside the box, with the call's state)

Pass them via `components` to `AgentChat`, `AssistantModal`, or `AssistantSidebar`, and import
`@harness-ui/voice/voice.css` after harness-ui's stylesheet.

### More than one chat on a page

A page has one call, as it has one microphone, and the call belongs to the thread it was started on, as Happy's
belongs to a session. Each chat (each `AgentProvider`) draws its own `VoiceCall`. A call started in one shows only
there, the voice agent's `message` and `stop` reach only that thread, and only its runs are told to the call. Starting
a call in another chat ends the first, and so does opening another thread in the call's chat: the call was that
thread's.

A call's session reports on it through the `CallHandle` its `startSession` is given (status, mode, and the voice
agent's tools for the call's thread). What a session says of a call that has ended or been replaced is dropped, so a
session's late teardown never reaches the call after it. `DictationVoice` is drawn in each chat, since its session is that chat's thread's
own. `ElevenLabsVoice` is drawn once on the page, since its session takes a call for any thread.

A host with its own controls (the orb) uses `useVoiceCall(credentials)` in the chat: `start`, `end`, and the call as
that thread sees it (`status`, `state`, `waiting`, and `elsewhere` while another thread has the call).
`startRealtimeSession(credentials, thread)` takes the thread the call is for, and ends the call on first.
