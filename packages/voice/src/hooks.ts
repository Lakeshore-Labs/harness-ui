// What the call hears of the chat. Port of Happy's packages/happy-app/sources/realtime/hooks/voiceHooks.ts@b5acacf
// (MIT, see NOTICE): its two channels and prompt queue (:15-98), for one thread instead of many sessions.
//
// Two update channels:
// - sendContext()  → silent background injection (sendContextualUpdate), always immediate
// - sendPrompt()  → triggers agent response (sendTextMessage), queued while anyone is speaking
//
// Prompt queue flushes automatically when realtimeMode transitions to 'idle'.
import { getVoiceSession, isVoiceSessionStarted, voiceStore } from "./session"

// Prompt queue — batched text messages that trigger agent responses
let pendingPrompts: string[] = []

// Subscribe to realtimeMode changes to flush when idle
let unsubscribeMode: (() => void) | null = null
let lastRealtimeMode: string | null = null

function ensureModeSubscription() {
  if (unsubscribeMode) return
  lastRealtimeMode = voiceStore.getState().realtimeMode
  unsubscribeMode = voiceStore.subscribe((state) => {
    const mode = state.realtimeMode
    if (mode !== lastRealtimeMode) {
      lastRealtimeMode = mode
      if (mode === "idle") {
        flushPendingPrompts()
      }
    }
  })
}

function flushPendingPrompts() {
  if (pendingPrompts.length === 0) return
  const voice = getVoiceSession()
  if (!voice || !isVoiceSessionStarted()) {
    pendingPrompts = []
    return
  }
  const batched = pendingPrompts.join("\n\n")
  pendingPrompts = []
  voice.sendTextMessage(batched)
}

/**
 * Send silent background context — always immediate, never queued.
 */
function sendContext(update: string | null | undefined) {
  if (!update) return
  const voice = getVoiceSession()
  if (!voice || !isVoiceSessionStarted()) return
  voice.sendContextualUpdate(update)
}

/**
 * Send a prompt that triggers an agent response.
 * Queued while anyone (user or agent) is speaking, flushed on idle.
 */
function sendPrompt(update: string | null | undefined) {
  if (!update) return
  const voice = getVoiceSession()
  if (!voice || !isVoiceSessionStarted()) return

  const mode = voiceStore.getState().realtimeMode
  if (mode === "idle") {
    voice.sendTextMessage(update)
  } else {
    pendingPrompts.push(update)
  }
}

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
    sendContext(text && `Agent: \n<text>${text}</text>`)
    sendPrompt(cue({ working: false }))
  },

  /**
   * The run stopped for the person's answer (an approval, a question). Happy's onPermissionRequested
   * (:166-172), but the answer stays in the app (docs/agent-voice-call.md:888-889, :935): only a cue.
   */
  onInputNeeded() {
    sendPrompt(cue({ working: false, needsInput: true }))
  },

  /**
   * Called when voice session starts (:189-209, without the session directory and context).
   */
  onVoiceStarted() {
    pendingPrompts = []
    ensureModeSubscription()
  },

  /**
   * Called when voice session stops (:225-231)
   */
  onVoiceStopped() {
    pendingPrompts = []
  },
}
