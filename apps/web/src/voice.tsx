// The voice chat in the composer (ComposerVoice), offered always; the host's routes do the talking (examples/host
// -elevenlabs-agent; without them a call ends with a toast). Loaded with the composer, as its own chunk. Two ways to
// talk, the page's choice:
// - one AI (the default): the chat's own. ElevenLabs Scribe writes your words into the composer and ElevenLabs reads
//   the answer aloud (DictationVoice); the host's POST /voice/scribe-token and /voice/speech pass ElevenLabs' answers on.
// - ?voice=agent: ElevenLabs' hosted agent talks with you and relays to the chat (ElevenLabsVoice); the host's
//   GET /voice/token answers with its conversation token as ElevenLabs sends it ({token}).
import type { ReactNode } from "react"
import { DictationVoice, VoiceCall, VoiceOrb, voiceStore } from "@harness-ui/voice"
import { ElevenLabsVoice } from "@harness-ui/voice-elevenlabs"
import { CommitStrategy, ElevenLabsScribeAdapter } from "@harness-ui/voice-elevenlabs/scribe"
import { ElevenLabsSpeechAdapter } from "@harness-ui/voice-elevenlabs/speech"

const agentVoice = new URLSearchParams(location.search).get("voice") === "agent"
// appbox's Scribe settings (platform/llmgateway/elevenlabs/scribe.go): a 0.4 s pause commits ("its default 1.5 s was
// the largest part of the wait for an answer, and 0.4 s cut no words"), and ElevenLabs keeps nothing. The assets are
// the build's own (vite.config.ts copies them to /voice/assets/).
const dictation = new ElevenLabsScribeAdapter({
  tokenEndpoint: "/voice/scribe-token",
  vadAssetPath: "/voice/assets/",
  onnxWasmPath: "/voice/assets/",
  commitStrategy: CommitStrategy.VAD,
  vadSilenceThresholdSecs: 0.4,
  enableLogging: false,
  filterBackgroundAudio: true,
  deviceId: () => voiceStore.getState().micDeviceId, // the call's Mic Selector
})
const speech = new ElevenLabsSpeechAdapter({ apiUrl: "/voice/speech", workletUrl: "/voice/assets/audioConcatProcessor.js" })

const credentials = async () => {
  if (!agentVoice) return {}
  const response = await fetch("/voice/token")
  if (!response.ok) throw new Error(`GET /voice/token failed: ${response.status}`)
  return { conversationToken: ((await response.json()) as { token: string }).token }
}

export default function Voice({ children }: { children?: ReactNode }) {
  return (
    <>
      {!agentVoice && <DictationVoice dictation={dictation} speech={speech} maxSentences={3} />}
      <VoiceCall credentials={credentials}>{children}</VoiceCall>
    </>
  )
}

export { VoiceOrb }

// The orb's call (?layout=orb): the same credentials, and the chat's own voice session drawn in the orb's chat
// (DictationVoice, the chat's own AI); the hosted agent's is the page's (PageVoice).
export const orbVoice = {
  credentials,
  session: agentVoice ? undefined : <DictationVoice dictation={dictation} speech={speech} maxSentences={3} />,
}

/** The hosted agent's session (?voice=agent), the page's one, for a call in any chat: drawn once, at the page's root,
 * as Happy draws its RealtimeProvider. */
export const PageVoice = () => (agentVoice ? <ElevenLabsVoice /> : null)
