// The loop of a voice call with one AI, the chat's own: what DictationVoice (dictation-voice.tsx, which says whose
// loop it is) runs on the thread, apart from React so it can be run against a fake thread and adapters.
import type { DictationAdapter, SpeechSynthesisAdapter, ThreadRuntime } from "@assistant-ui/react"
import { toast } from "sonner"
import { steerOrAppend } from "@harness-ui/ui/lib/steer"
import { registerVoiceSession, voiceStore } from "./session"
import { sounds, WORKING_EVERY_MS } from "./sounds"
import { sentencesToSay } from "./spoken"
import type { CallHandle, PausableDictation, VoiceSession } from "./types"

// Registers the thread's VoiceSession, which VoiceCall and VoiceOrb drive for a call on that thread, and returns what
// ends it.
export function dictationCall({
  thread,
  steer,
  dictation,
  speech,
  interruption,
  maxSentences,
}: {
  thread: ThreadRuntime
  // The agent's steer (agent-react): text into the running turn, false when no turn took it.
  steer: (text: string) => Promise<boolean>
  dictation: DictationAdapter
  speech: SpeechSynthesisAdapter
  interruption: boolean
  // The most sentences said of one turn's answer (any words the agent writes before a tool call count); unset, all its prose.
  maxSentences?: number
}): () => void {
  const composer = thread.composer
  // The call this session is in, which it reports to, while it is in one; and whether its chat has gone (a start
  // still pending then goes no further).
  let call: CallHandle | null = null
  let disposed = false
  const setRealtimeStatus = (status: "connecting" | "connected" | "disconnected") => call?.status(status)
  const setRealtimeMode = (mode: "idle" | "agent-speaking" | "user-speaking") => call?.mode(mode)
  let active = false
  let audioMuted = false
  let before = new Set<string>() // messages there when the call started, never said
  let listening: DictationAdapter.Session | null = null
  // The utterance being heard: whether it began while the answer played (and so isn't taken), and the text the call
  // put in the composer, the only text it clears (what the person typed stays).
  let hearing: "taken" | "ignored" | null = null
  let shown = ""
  const show = (text: string) => {
    composer.setText(text)
    shown = text
  }
  const unshow = () => {
    if (shown && composer.getState().text === shown) composer.setText("")
    shown = ""
  }

  // What is being said and waits to be said, in order: the speech adapter makes each sentence as it is handed over
  // and plays it after the one before (ElevenLabsSpeechAdapter chains its utterances).
  let speaking: SpeechSynthesisAdapter.Utterance[] = []
  let saying: string | null = null // the turn being said: the id of the person's message that opened it ("": none)
  const unsaid = new Set<string>() // turns whose speech was stopped or failed

  // While the answer plays, without interruption, the dictation takes no new speech (and so sends none).
  const hold = (held: boolean) => {
    if (!interruption) (listening as PausableDictation | null)?.pause?.(held)
  }
  const stopSpeaking = () => {
    if (saying !== null) unsaid.add(saying)
    const all = speaking
    speaking = []
    all.forEach((u) => u.cancel())
    hold(false)
    setRealtimeMode("idle")
  }
  const say = (text: string) => {
    if (!text || audioMuted || (saying !== null && unsaid.has(saying))) return
    const answer = saying
    const utterance = speech.speak(text)
    speaking.push(utterance)
    if (speaking.length === 1) hold(true)
    utterance.subscribe(() => {
      if (!speaking.includes(utterance)) return
      if (utterance.status.type === "running") setRealtimeMode("agent-speaking")
      if (utterance.status.type !== "ended") return
      speaking = speaking.filter((u) => u !== utterance)
      if (!speaking.length) hold(false)
      if (utterance.status.reason === "error" && !(answer !== null && unsaid.has(answer))) {
        console.error("voice: the answer could not be spoken:", utterance.status.error)
        toast.error("The answer couldn't be spoken", { description: String(utterance.status.error ?? "") || undefined })
        stopSpeaking()
      }
      if (!speaking.length) setRealtimeMode("idle")
    })
  }

  // Words go only while the call is on its own conversation (CallHandle.live): not once it has ended or another
  // thread is open, also when a steer comes back refused.
  const send = (text: string) => {
    const during = call
    const live = () => during !== null && call === during && during.live()
    if (live()) steerOrAppend(thread, steer, text, live)
  }

  const listen = () => {
    const dictating = dictation.listen()
    listening = dictating
    if (speaking.length) hold(true)
    hearing = null
    dictating.onSpeechStart(() => {
      if (listening !== dictating || voiceStore.getState().realtimeStatus === "connected") return
      setRealtimeStatus("connected")
      sounds.listening()
    })
    // Dictation that ends by itself (it couldn't start, or failed) ends the call.
    dictating.onSpeechEnd(() => {
      if (listening !== dictating) return
      console.error("voice: transcription ended, so the call ends")
      toast.error("The voice call ended", { description: "The microphone or the transcription stopped." })
      listening = null
      void session.endSession()
    })
    dictating.onSpeech(({ transcript, isFinal }) => {
      if (listening !== dictating) return
      hearing ??= speaking.length && !interruption ? "ignored" : "taken"
      const taken = hearing === "taken"
      if (isFinal === false) {
        if (!taken) return
        if (speaking.length) stopSpeaking()
        show(transcript)
        setRealtimeMode("user-speaking")
        return
      }
      hearing = null
      if (!taken) return
      unshow()
      setRealtimeMode("idle")
      if (!transcript.trim()) return
      sounds.heard()
      send(transcript.trim())
    })
  }
  const stopListening = () => {
    listening?.cancel()
    listening = null
  }

  const session: VoiceSession = {
    async startSession(_config, handle) {
      if (disposed) {
        handle.status("disconnected")
        return null
      }
      call = handle
      active = true
      before = new Set(thread.getState().messages.map((m) => m.id))
      // A call of its own: nothing an earlier call stopped or said carries over.
      saying = null
      unsaid.clear()
      toldOf.clear()
      sounds.connecting()
      setRealtimeStatus("connecting")
      listen()
      return null
    },
    async endSession() {
      if (active) sounds.ended()
      active = false
      clearInterval(working)
      working = undefined
      stopListening()
      stopSpeaking()
      unshow()
      setRealtimeStatus("disconnected")
      call = null
    },
    // One AI: the chat is the conversation, so nothing is relayed to a second one.
    sendTextMessage() {},
    sendContextualUpdate() {},
    getVolume: () => 0,
    setMicMuted(muted) {
      if (muted) {
        if (listening) sounds.muted()
        stopListening()
        unshow() // a sentence half said isn't sent (CallOverlay's toggleMute drops its recording)
        setRealtimeMode("idle")
      } else if (active && !listening) {
        sounds.unmuted()
        listen()
      }
    },
    stopSpeaking,
    setAudioMuted(muted) {
      audioMuted = muted
      if (muted) stopSpeaking()
    },
  }
  const unregister = registerVoiceSession(session, thread)

  // A turn's answer is every assistant message after the person's message: Open WebUI's call says one response
  // message, started once per prompt (Chat.svelte@main:5265, chat:start with the responseMessageId), its tool calls
  // inside it (message.output), and stops the audio only for a new one (CallOverlay.svelte@main:735-745); react-ag-ui
  // gives each text the agent writes a message of its own (any words before a tool call, then the answer). Each text
  // part is said as it streams, in order, one after another: a part is final once a tool call or more text follows
  // it, a later message of the turn came, or the turn ended. While a turn runs the working sound repeats when nothing
  // is being said.
  const said = new Map<string, number>()
  const toldOf = new Map<string, number>() // sentences said of each turn, for maxSentences
  let working: ReturnType<typeof setInterval> | undefined
  let wasRunning = thread.getState().isRunning
  const offThread = thread.subscribe(() => {
    const { isRunning, messages } = thread.getState()
    const written = isRunning || wasRunning // a turn is writing, or just ended
    wasRunning = isRunning
    if (active && isRunning && !working)
      working = setInterval(() => {
        if (!speaking.length && !audioMuted && voiceStore.getState().realtimeMode !== "user-speaking") sounds.working()
      }, WORKING_EVERY_MS)
    else if (!isRunning && working) {
      clearInterval(working)
      working = undefined
    }
    const last = messages.at(-1)
    const opened = messages.findLastIndex((m) => m.role === "user")
    const turn = opened >= 0 ? messages[opened].id : ""
    // An answer stopped (the composer's Stop) or failed isn't said further, and what of it is queued stops too (Open
    // WebUI says nothing of a message with an error; the Stop is ours, the call's interrupt being a UI action).
    if (active && last?.role === "assistant" && last.status?.type === "incomplete" && turn === saying && speaking.length)
      stopSpeaking()
    if (!active || last?.role !== "assistant" || before.has(last.id) || last.status?.type === "incomplete") return
    if (turn !== saying) {
      // A turn is said as it is written (Open WebUI says what its chat events stream), or at its end if it came all at
      // once: one first seen outside a turn, as when another thread is opened during the call or the thread's history
      // loads after it started, is never said. A new turn stops what is still said of the last one.
      if (!written) return void messages.slice(opened + 1).forEach((m) => m.role === "assistant" && before.add(m.id))
      if (speaking.length) stopSpeaking()
      saying = turn
    }
    const answer = messages.slice(opened + 1).filter((m) => m.role === "assistant" && !before.has(m.id))
    answer.forEach((m, at) => {
      const later = at < answer.length - 1
      m.content.forEach((part, i) => {
        if (part.type !== "text") return
        const key = `${m.id}:${i}`
        const final = later || i < m.content.length - 1 || m.status?.type !== "running"
        const ready = sentencesToSay(part.text, said.get(key) ?? 0, final)
        said.set(key, (said.get(key) ?? 0) + ready.length)
        const told = toldOf.get(turn) ?? 0
        const room = maxSentences === undefined ? ready : ready.slice(0, Math.max(0, maxSentences - told))
        toldOf.set(turn, told + room.length)
        room.forEach(say)
      })
    })
  })

  return () => {
    disposed = true
    unregister()
    offThread()
    clearInterval(working)
    if (active) void session.endSession()
  }
}
