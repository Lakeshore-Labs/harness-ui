// What the call hears of the chat. Port of Happy's packages/happy-app/sources/realtime/hooks/voiceHooks.ts@b5acacf
// (MIT, see NOTICE): its two channels (:15-98), session.ts's sendContext and sendPrompt, which hold a prompt while
// anyone speaks and send it at the next pause, for the call's thread instead of many sessions. The queue is the
// call's (session.ts), so a call's cues never reach the next call.

import { sendContext, sendPrompt } from "./session"

// A cue is "[app] " and a JSON of facts, never wording (Happy docs/agent-voice-call.md@7b5683b70:746-750); the
// facts are named as v3's readConversation names them, `working` and `needsInput` (:1078).
const cue = (facts: object) => `[app] ${JSON.stringify(facts)}`

export const voiceHooks = {
  /**
   * The run ended (not on an approval): its final text as context, then a cue to speak. Happy's onMessages
   * (:177-183, the agent-text line of contextFormatters.ts:41, "Claude Code" being whichever agent) and onReady
   * (:214-220), but only the final text: no per-message or tool-call updates (rev-voice-happy §4.2).
   */
  onRunEnded(text: string) {
    if (text) sendContext(`Agent: \n<text>${text}</text>`)
    sendPrompt(cue({ working: false }))
  },

  /**
   * The run stopped for the person's answer (an approval, a question). Happy's onPermissionRequested
   * (:166-172), but the answer stays in the app (docs/agent-voice-call.md:888-889, :935): only a cue.
   */
  onInputNeeded() {
    sendPrompt(cue({ working: false, needsInput: true }))
  },
}
