// A voice call with one AI, the chat's own: mount inside AgentProvider with a dictation adapter that commits at each
// pause and a speech adapter (assistant-ui's interfaces; voice-elevenlabs has both). VoiceCall and VoiceOrb drive it
// as they drive a provider's session (it registers a VoiceSession).
//
// The loop is Open WebUI's voice call (src/lib/components/chat/MessageInput/CallOverlay.svelte@0666e59d2):
// - one dictation session for the call; its words show in the composer as they come, and each committed utterance
//   goes to the chat (its transcribeHandler -> submitPrompt), steered into the turn if one is open;
// - the answer is said a sentence at a time as it streams (Chat.svelte dispatchCallOverlayAudio, sentencesToSay),
//   played in order (its messages[id] queue); a new answer stops the last (chatStartHandler); a stopped or failed
//   answer isn't said further (stopAllAudio, failedMessages);
// - while it plays, what begins to be said isn't taken (its voiceInterruption, off by default, zeroes the microphone);
//   an utterance already under way is finished and sent, as its recording is. Pressing the orb stops the speech
//   ("Tap to interrupt"). Unlike there, neither stops the turn: it goes on, steerable, and the composer's Stop ends it;
// - errors are toasts (its toast.error).
// The adapters are driven directly: the composer's own dictation is push-to-talk and ends at each send.
import { useLayoutEffect, useRef } from "react"
import type { DictationAdapter, SpeechSynthesisAdapter } from "@assistant-ui/react"
import { useAgent } from "@harness-ui/ui/components/agent-provider"
import { dictationCall } from "./dictation-call"

// interruption: speech heard while the answer plays stops the speech (Open WebUI's voiceInterruption, which also stops
// the turn). Off, as there by default, its own voice coming back or a noise can't cut it off mid-sentence, and a
// dictation that can pause (PausableDictation) takes no new speech then, so none is sent.
// maxSentences: the most sentences said of one answer; unset, all its prose up to its first list or table.
export function DictationVoice({
  dictation,
  speech,
  interruption = false,
  maxSentences,
}: {
  dictation: DictationAdapter
  speech: SpeechSynthesisAdapter
  interruption?: boolean
  maxSentences?: number
}) {
  const { runtime, steer } = useAgent()
  // Read when an utterance is sent, so a new steer doesn't restart the call.
  const steerRef = useRef(steer)
  useLayoutEffect(() => {
    steerRef.current = steer
  }, [steer])

  useLayoutEffect(
    () =>
      dictationCall({ thread: runtime.thread, steer: (text) => steerRef.current(text), dictation, speech, interruption, maxSentences }),
    [runtime, dictation, speech, interruption, maxSentences],
  )

  return null
}
