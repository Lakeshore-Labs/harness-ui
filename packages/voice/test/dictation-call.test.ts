// The call's loop (src/dictation-call.ts) against a fake thread, dictation adapter and speech adapter: what is heard
// goes to the chat, and what the chat answers is said.
import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import { afterEach, beforeEach, mock, test } from "node:test"

// The sources import each other without extensions, as the bundler takes them.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (error) {
      if (specifier.startsWith(".")) return next(`${specifier}.ts`, context)
      throw error
    }
  },
})
const { dictationCall } = await import("../src/dictation-call.ts")
const { currentCall, getVoiceSession, registerVoiceSession, startRealtimeSession, stopCall, stopRealtimeSession, voiceStore } = await import("../src/session.ts")
type CallHandle = import("../src/types.ts").CallHandle
const { sounds } = await import("../src/sounds.ts")
const { voiceHooks } = await import("../src/hooks.ts")
const { sendToThread } = await import("../src/client-tools.ts")
const { toast } = await import("sonner")

type Message = { id: string; role: "user" | "assistant"; status?: { type: string }; content: { type: string; text?: string }[] }
const user = (id: string, text: string): Message => ({ id, role: "user", content: [{ type: "text", text }] })
const answer = (id: string, status: string, ...texts: string[]): Message => ({
  id,
  role: "assistant",
  status: { type: status },
  content: texts.map((text) => (text === "tool" ? { type: "tool-call" } : { type: "text", text })),
})
// Sentences long enough to be said on their own (spoken.ts joins a short one to the next).
const ONE = "The first sentence of the answer is long enough to stand alone."
const TWO = "The second sentence of the answer is also long enough for that."
const THREE = "The third sentence of the answer is the last one it has to say."

// The thread, as far as the loop uses assistant-ui's ThreadRuntime.
const fakeThread = () => {
  const listeners = new Set<() => void>()
  const state = { isRunning: false, messages: [] as Message[] }
  let text = ""
  return {
    appended: [] as string[],
    getState: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    append(message: { content: { text: string }[] }) {
      this.appended.push(message.content[0].text)
    },
    composer: { setText: (next: string) => void (text = next), getState: () => ({ text }) },
    // The thread changes: a run starts or ends, messages come.
    set(isRunning: boolean, ...messages: Message[]) {
      Object.assign(state, { isRunning, messages })
      for (const listener of listeners) listener()
    },
  }
}
// The dictation adapter: each listen() is a microphone the test speaks into.
const fakeDictation = () => {
  const sessions: { cancelled: boolean; paused: boolean; start: () => void; hear: (transcript: string, isFinal: boolean) => void; end: () => void }[] = []
  return {
    sessions,
    listen() {
      const on = {
        start: () => {},
        speech: (() => {}) as (result: { transcript: string; isFinal: boolean }) => void,
        end: (() => {}) as (result: { transcript: string }) => void,
      }
      const session = { cancelled: false, paused: false, start: () => on.start(), hear: (transcript: string, isFinal: boolean) => on.speech({ transcript, isFinal }), end: () => on.end({ transcript: "" }) }
      sessions.push(session)
      return {
        status: { type: "starting" as const },
        stop: async () => {},
        cancel: () => void (session.cancelled = true),
        pause: (paused: boolean) => void (session.paused = paused),
        onSpeechStart: (callback: () => void) => ((on.start = callback), () => {}),
        onSpeech: (callback: typeof on.speech) => ((on.speech = callback), () => {}),
        onSpeechEnd: (callback: typeof on.end) => ((on.end = callback), () => {}),
      }
    },
  }
}
// The speech adapter: each utterance plays when the test says so.
const fakeSpeech = () => {
  const spoken: { text: string; cancelled: boolean; run: () => void; end: (reason: "finished" | "error") => void }[] = []
  return {
    spoken,
    said: () => spoken.map((utterance) => utterance.text),
    speak(text: string) {
      let status: { type: string; reason?: string; error?: unknown } = { type: "starting" }
      const subscribers = new Set<() => void>()
      const change = (next: typeof status) => {
        status = next
        for (const subscriber of subscribers) subscriber()
      }
      const utterance = {
        text,
        cancelled: false,
        run: () => change({ type: "running" }),
        end: (reason: "finished" | "error") => change({ type: "ended", reason, error: reason === "error" ? new Error("speech: 500") : undefined }),
      }
      spoken.push(utterance)
      return {
        get status() {
          return status
        },
        cancel: () => {
          utterance.cancelled = true
          change({ type: "ended", reason: "cancelled" })
        },
        subscribe: (subscriber: () => void) => {
          subscribers.add(subscriber)
          return () => subscribers.delete(subscriber)
        },
      }
    },
  }
}

const task = () => new Promise((resolve) => setImmediate(resolve)) // a steer answers
let heard: string[] = [] // the sounds played
let toasts: string[] = []
let end = () => {}
beforeEach(() => {
  heard = []
  toasts = []
  for (const name of Object.keys(sounds) as (keyof typeof sounds)[]) mock.method(sounds, name, () => void heard.push(name))
  mock.method(toast, "error", (message: string) => void toasts.push(message))
  mock.method(console, "error", () => {})
  mock.method(console, "warn", () => {})
})
afterEach(() => {
  end()
  mock.restoreAll()
  mock.timers.reset()
})

// A call's thread: the fake thread, which the call's composer actions do nothing to.
const callFor = (thread: object) => ({ id: thread, send() {}, stop() {} })
const noCredentials = async () => ({})

// A call under way on a thread that already has an exchange.
const call = async ({
  interruption = false,
  maxSentences = undefined as number | undefined,
  steer = (async () => false) as (text: string) => Promise<boolean>,
} = {}) => {
  const thread = fakeThread()
  const dictation = fakeDictation()
  const speech = fakeSpeech()
  thread.set(false, user("u0", "Earlier."), answer("a0", "complete", ONE))
  end = dictationCall({ thread: thread as never, steer, dictation: dictation as never, speech: speech as never, interruption, maxSentences })
  await startRealtimeSession(noCredentials, callFor(thread))
  const session = getVoiceSession()!
  return { thread, dictation, speech, session, mic: () => dictation.sessions.at(-1)! }
}
const status = () => voiceStore.getState().realtimeStatus
const mode = () => voiceStore.getState().realtimeMode

test("a call connects once dictation runs, and ends with its sounds and state", async () => {
  const { session, mic } = await call()
  assert.equal(status(), "connecting")
  mic().start()
  assert.equal(status(), "connected")
  await session.endSession()
  assert.equal(status(), "disconnected")
  assert.equal(mic().cancelled, true)
  assert.deepEqual(heard, ["connecting", "listening", "ended"])
})

test("words show in the composer as they come, and a committed utterance goes to the chat", async () => {
  const { thread, mic } = await call()
  mic().start()
  mic().hear("What is", false)
  assert.equal(thread.composer.getState().text, "What is")
  assert.equal(mode(), "user-speaking")
  mic().hear("What is the capital of France? ", true)
  assert.equal(thread.composer.getState().text, "")
  assert.equal(mode(), "idle")
  assert.deepEqual(thread.appended, ["What is the capital of France?"])
  mic().hear("Hm", false)
  mic().hear("", true) // no words committed
  assert.equal(thread.composer.getState().text, "")
  assert.equal(thread.appended.length, 1)
})

test("what the person typed over the shown words stays", async () => {
  const { thread, mic } = await call()
  mic().hear("What is", false)
  thread.composer.setText("my own text")
  mic().hear("What is it?", true)
  assert.equal(thread.composer.getState().text, "my own text")
})

test("an utterance during a turn is steered into it, and appended when no turn takes it", async () => {
  const steered: string[] = []
  let takes = true
  const { thread, mic } = await call({
    steer: async (text) => {
      steered.push(text)
      return takes
    },
  })
  thread.set(true, user("u1", "Go."), answer("a1", "running", ""))
  mic().hear("Also this.", false)
  mic().hear("Also this.", true)
  await task()
  assert.deepEqual([steered, thread.appended], [["Also this."], []])
  takes = false
  thread.set(false, user("u1", "Go."), answer("a1", "requires-action", "")) // waiting on an approval
  mic().hear("And that.", false)
  mic().hear("And that.", true)
  await task()
  assert.deepEqual([steered, thread.appended], [["Also this.", "And that."], ["And that."]])
})

test("the answer is said a sentence at a time as it streams, and no answer from before the call", async () => {
  const { thread, speech } = await call()
  assert.deepEqual(speech.said(), [])
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} The sec`))
  assert.deepEqual(speech.said(), [ONE])
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} ${TWO}`))
  assert.deepEqual(speech.said(), [ONE], "the last sentence may be unfinished")
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} ${TWO}`, "tool"))
  assert.deepEqual(speech.said(), [ONE, TWO], "a text part is final once a tool call follows it")
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} ${TWO}`, "tool", THREE))
  thread.set(false, user("u1", "Go."), answer("a1", "complete", `${ONE} ${TWO}`, "tool", THREE))
  assert.deepEqual(speech.said(), [ONE, TWO, THREE])
  assert.equal(mode(), "idle")
  speech.spoken[0].run()
  assert.equal(mode(), "agent-speaking")
  speech.spoken.forEach((utterance) => utterance.end("finished"))
  assert.equal(mode(), "idle")
})

test("an answer first seen outside a turn is never said: another thread opened during the call, or history loading", async () => {
  const { thread, speech } = await call()
  thread.set(false, user("b1", "Yesterday."), answer("b2", "complete", `${ONE} ${TWO}`)) // the other thread's
  assert.deepEqual(speech.said(), [])
  thread.set(false, user("b1", "Yesterday."), answer("b2", "complete", `${ONE} ${TWO}`)) // told again
  assert.deepEqual(speech.said(), [])
  thread.set(true, user("b1", "Yesterday."), answer("b2", "complete", `${ONE} ${TWO}`), user("b3", "Go."))
  thread.set(true, user("b1", "Yesterday."), answer("b2", "complete", `${ONE} ${TWO}`), user("b3", "Go."), answer("b4", "running", `${THREE} x`))
  assert.deepEqual(speech.said(), [THREE], "what is written there during the call is said")
})

test("an answer that came all at once, first seen as its turn ended, is said", async () => {
  const { thread, speech } = await call()
  thread.set(true, user("u1", "Go."))
  thread.set(false, user("u1", "Go."), answer("a1", "complete", "Done."))
  assert.deepEqual(speech.said(), ["Done."])
})

test("an answer that stopped or failed isn't said further, and what of it was queued stops", async () => {
  const { thread, speech } = await call()
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} The sec`))
  thread.set(false, user("u1", "Go."), answer("a1", "incomplete", `${ONE} The second was cut`))
  assert.deepEqual(speech.said(), [ONE])
  assert.deepEqual(speech.spoken.map((utterance) => utterance.cancelled), [true])
})

test("a new answer stops the one being said", async () => {
  const { thread, speech } = await call()
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} ${TWO} x`))
  thread.set(true, user("u1", "Go."), answer("a1", "complete", `${ONE} ${TWO}`), user("u2", "More."), answer("a2", "running", `${THREE} x`))
  assert.deepEqual(speech.spoken.map((utterance) => utterance.cancelled), [true, true, false])
})

test("while the answer plays, what begins to be said isn't taken; an utterance already under way is", async () => {
  const { thread, speech, mic } = await call()
  mic().hear("Tell me", false) // under way before the answer plays
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} x`))
  mic().hear("Tell me more.", true)
  await task()
  assert.deepEqual(thread.appended, ["Tell me more."])
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} ${TWO} x`))
  const playing = speech.spoken.at(-1)!
  playing.run()
  mic().hear("its own voice", false)
  assert.equal(thread.composer.getState().text, "")
  mic().hear("its own voice coming back", true)
  await task()
  assert.equal(thread.appended.length, 1)
  assert.equal(playing.cancelled, false)
  speech.spoken.forEach((utterance) => utterance.end("finished"))
  mic().hear("Thanks.", false)
  mic().hear("Thanks.", true)
  await task()
  assert.deepEqual(thread.appended, ["Tell me more.", "Thanks."])
})

test("with interruption, speech stops the answer being said and is taken", async () => {
  const { thread, speech, mic } = await call({ interruption: true })
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} x`))
  speech.spoken[0].run()
  mic().hear("Wait", false)
  assert.equal(speech.spoken[0].cancelled, true)
  assert.equal(mode(), "user-speaking")
  mic().hear("Wait.", true)
  await task()
  assert.deepEqual(thread.appended, ["Wait."])
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} ${TWO} x`))
  assert.deepEqual(speech.said(), [ONE], "the answer it interrupted isn't said further")
})

test("speech that fails is a toast, and the rest of that answer isn't said", async () => {
  const { thread, speech } = await call()
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} ${TWO} x`))
  speech.spoken[0].end("error")
  assert.deepEqual(toasts, ["The answer couldn't be spoken"])
  assert.equal(speech.spoken[1].cancelled, true)
  thread.set(false, user("u1", "Go."), answer("a1", "complete", `${ONE} ${TWO} ${THREE}`))
  assert.deepEqual(speech.said(), [ONE, TWO])
  assert.equal(toasts.length, 1)
  thread.set(true, user("u1", "Go."), answer("a1", "complete", ONE), user("u2", "More."), answer("a2", "running", `${THREE} x`))
  assert.deepEqual(speech.said(), [ONE, TWO, THREE], "the next answer is said")
})

test("the orb's stop ends what is being said and the rest of that answer, not the call", async () => {
  const { thread, speech, session } = await call()
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} ${TWO} x`))
  speech.spoken[0].run()
  session.stopSpeaking!()
  assert.deepEqual(speech.spoken.map((utterance) => utterance.cancelled), [true, true])
  assert.equal(mode(), "idle")
  thread.set(false, user("u1", "Go."), answer("a1", "complete", `${ONE} ${TWO} ${THREE}`))
  assert.equal(speech.spoken.length, 2)
  assert.equal(status(), "connecting") // the call goes on (no microphone yet in this test)
})

test("with the voice muted nothing is said, and unmuted it goes on from there", async () => {
  const { thread, speech, session } = await call()
  session.setAudioMuted(true)
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} ${TWO} x`))
  assert.deepEqual(speech.said(), [])
  session.setAudioMuted(false)
  thread.set(false, user("u1", "Go."), answer("a1", "complete", `${ONE} ${TWO} ${THREE}`))
  assert.deepEqual(speech.said(), [THREE])
})

test("muting the microphone drops a sentence half said, and unmuting listens again", async () => {
  const { thread, dictation, session, mic } = await call()
  mic().start()
  mic().hear("Half a sent", false)
  session.setMicMuted(true)
  assert.equal(mic().cancelled, true)
  assert.equal(thread.composer.getState().text, "")
  mic().hear("Half a sentence.", true) // from the session it left
  assert.deepEqual(thread.appended, [])
  session.setMicMuted(false)
  assert.equal(dictation.sessions.length, 2)
  mic().start()
  assert.equal(status(), "connected")
  mic().hear("Whole.", false)
  mic().hear("Whole.", true)
  assert.deepEqual(thread.appended, ["Whole."])
  assert.deepEqual(heard, ["connecting", "listening", "muted", "unmuted", "heard"])
})

test("dictation that ends by itself ends the call, with a toast", async () => {
  const { mic } = await call()
  mic().start()
  mic().end()
  assert.equal(status(), "disconnected")
  assert.deepEqual(toasts, ["The voice call ended"])
})

test("while a turn runs and nothing is said, the working sound repeats", async () => {
  mock.timers.enable({ apis: ["setInterval"] })
  const { thread, speech } = await call()
  thread.set(true, user("u1", "Go."), answer("a1", "running", ""))
  mock.timers.tick(1800 * 2)
  assert.deepEqual(heard, ["connecting", "working", "working"])
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} x`))
  mock.timers.tick(1800)
  assert.equal(heard.length, 3, "not while the answer is said")
  speech.spoken[0].end("finished")
  thread.set(false, user("u1", "Go."), answer("a1", "complete", ONE))
  mock.timers.tick(1800 * 2)
  assert.equal(heard.length, 3, "not once the turn ended")
})

test("ending the loop (the component unmounts) ends a call under way", async () => {
  const { mic } = await call()
  mic().start()
  end()
  assert.equal(status(), "disconnected")
  assert.equal(mic().cancelled, true)
})

test("while the answer plays the dictation is paused, so new speech isn't sent; it resumes when the speech ends", async () => {
  const { thread, speech, mic } = await call()
  mic().start()
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} ${TWO} x`))
  assert.equal(mic().paused, true)
  speech.spoken[0].run()
  speech.spoken[0].end("finished")
  assert.equal(mic().paused, true, "a sentence still waits")
  speech.spoken[1].run()
  speech.spoken[1].end("finished")
  assert.equal(mic().paused, false)
})

test("with interruption the dictation isn't paused while the answer plays", async () => {
  const { thread, mic } = await call({ interruption: true })
  mic().start()
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} x`))
  assert.equal(mic().paused, false)
})

test("maxSentences caps what is said of one answer, any words before a tool call included", async () => {
  const { thread, speech } = await call({ maxSentences: 2 })
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} x`))
  thread.set(false, user("u1", "Go."), answer("a1", "complete", `${ONE} ${TWO} ${THREE}`))
  assert.deepEqual(speech.said(), [ONE, TWO])
})

// react-ag-ui gives each text the agent writes a message of its own, so a turn with tool calls is several answers:
// any words the agent writes before a tool call, then the answer.
test("a turn of several messages is said in order, a later message not cutting off an earlier one", async () => {
  const { thread, speech } = await call()
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} x`))
  thread.set(true, user("u1", "Go."), answer("a1", "complete", ONE, "tool"), answer("a2", "running", `${TWO} x`))
  thread.set(false, user("u1", "Go."), answer("a1", "complete", ONE, "tool"), answer("a2", "complete", `${TWO} ${THREE}`))
  assert.deepEqual(speech.said(), [ONE, TWO, THREE])
  assert.deepEqual(speech.spoken.map((utterance) => utterance.cancelled), [false, false, false])
})

test("what an earlier message of the turn still held back is said once a later message comes", async () => {
  const { thread, speech } = await call()
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} ${TWO}`)) // TWO may yet go on: held
  assert.deepEqual(speech.said(), [ONE])
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} ${TWO}`), answer("a2", "running", `${THREE} x`))
  assert.deepEqual(speech.said(), [ONE, TWO, THREE])
})

test("maxSentences caps what is said of a whole turn, across its messages", async () => {
  const { thread, speech } = await call({ maxSentences: 2 })
  thread.set(true, user("u1", "Go."), answer("a1", "complete", ONE, "tool"), answer("a2", "running", `${TWO} x`))
  thread.set(false, user("u1", "Go."), answer("a1", "complete", ONE, "tool"), answer("a2", "complete", `${TWO} ${THREE}`))
  assert.deepEqual(speech.said(), [ONE, TWO])
})

test("a thread opened mid-turn is not said, earlier messages of that turn included, when the turn goes on", async () => {
  const { thread, speech } = await call()
  // Another thread, opened during the call, waiting on an approval: first seen outside a turn.
  thread.set(false, user("u1", "Go."), answer("a1", "complete", ONE, "tool"), answer("a2", "requires-action", "tool"))
  thread.set(true, user("u1", "Go."), answer("a1", "complete", ONE, "tool"), answer("a2", "complete", "tool"), answer("a3", "running", `${TWO} x`))
  assert.deepEqual(speech.said(), [TWO])
})

test("a turn with no person's message (an agent's greeting) is said, and stops like any other", async () => {
  const { thread, speech, session } = await call()
  thread.set(true, answer("g1", "running", `${ONE} ${TWO} x`))
  assert.deepEqual(speech.said(), [ONE, TWO])
  session.stopSpeaking()
  thread.set(false, answer("g1", "complete", `${ONE} ${TWO} ${THREE}`))
  assert.deepEqual(speech.said(), [ONE, TWO]) // the rest of the stopped turn isn't said
})

test("a new call says the turn an ended call left paused, once it goes on", async () => {
  const { thread, speech } = await call()
  thread.set(true, user("u1", "Go."), answer("a1", "running", `${ONE} x`))
  thread.set(false, user("u1", "Go."), answer("a1", "requires-action", ONE, "tool"))
  await stopRealtimeSession() // stops what was said of u1's turn
  await startRealtimeSession(noCredentials, callFor(thread))
  thread.set(true, user("u1", "Go."), answer("a1", "complete", ONE, "tool"), answer("a2", "running", `${TWO} x`))
  assert.ok(speech.said().includes(TWO), `said ${JSON.stringify(speech.said())}`)
})

// A provider's session (the hosted agent's), the page's, which takes a call for any thread; it counts its calls.
// Its last call's handle is how the hosted agent reaches the call: its tools, and what it reports.
const pageSession = () => {
  const calls = { started: 0, ended: 0 }
  let last: CallHandle | undefined
  const session = {
    startSession: async (_config: object, call: CallHandle) => {
      calls.started++
      last = call
      call.status("connected")
      return null
    },
    endSession: async () => void calls.ended++,
    sendTextMessage() {},
    sendContextualUpdate() {},
    getVolume: () => 0,
    setMicMuted() {},
    setAudioMuted() {},
  }
  return { calls, call: () => last!, unregister: registerVoiceSession(session) }
}

test("the voice agent's message goes into the running turn and its stop stops it, as the composer's send and Stop do", async () => {
  const thread = fakeThread()
  const steered: string[] = []
  let stopped = 0
  const page = pageSession()
  await startRealtimeSession(noCredentials, {
    id: thread,
    send: (text) =>
      sendToThread(thread as never, async (text) => {
        steered.push(text)
        return true
      }, text),
    stop: () => void stopped++,
  })
  thread.set(true, user("u1", "Go."), answer("a1", "running", ""))
  assert.equal(await page.call().tools.message({ text: "Stop that." }), "ok")
  await task()
  assert.deepEqual([steered, thread.appended], [["Stop that."], []])
  thread.set(false, user("u1", "Go."), answer("a1", "complete", "Done."))
  await page.call().tools.message({ text: "Now this." })
  assert.deepEqual([steered, thread.appended], [["Stop that."], ["Now this."]])
  assert.equal(await page.call().tools.stop(), "ok")
  assert.equal(stopped, 1)
  await stopRealtimeSession()
  page.unregister()
})

test("the call is the thread's it was started for: the voice agent's words go to that thread, not to another on the page", async () => {
  const page = pageSession()
  const sent: string[] = []
  const a = { id: {}, send: (text: string) => void sent.push(text), stop() {} }
  await startRealtimeSession(noCredentials, a)
  const tools = page.call().tools
  await tools.message({ text: "For A." })
  assert.deepEqual(sent, ["For A."])
  assert.equal(voiceStore.getState().thread, a)
  await stopRealtimeSession()
  assert.equal(voiceStore.getState().thread, null, "an ended call is no thread's")
  assert.equal(await tools.message({ text: "To nobody." }), "error (the call is over)", "a call's tools reach nothing once it ends")
  page.unregister()
})

test("a call started for another thread ends the one on: one microphone, one call", async () => {
  const page = pageSession()
  const a = { id: {}, send() {}, stop() {} }
  const b = { id: {}, send() {}, stop() {} }
  await startRealtimeSession(noCredentials, a)
  await startRealtimeSession(noCredentials, b)
  assert.deepEqual(page.calls, { started: 2, ended: 1 })
  assert.equal(voiceStore.getState().thread, b)
  assert.equal(voiceStore.getState().realtimeStatus, "connected")
  await stopRealtimeSession()
  page.unregister()
})

test("with its own AI, each thread's call is its own session: started for one thread, the other's is left alone", async () => {
  const one = fakeThread()
  const two = fakeThread()
  const dictations = [fakeDictation(), fakeDictation()]
  const ends = [one, two].map((thread, i) =>
    dictationCall({ thread: thread as never, steer: async () => false, dictation: dictations[i] as never, speech: fakeSpeech() as never, interruption: false }),
  )
  end = () => ends.forEach((e) => e())
  await startRealtimeSession(noCredentials, { id: one, send() {}, stop() {} })
  assert.deepEqual(dictations.map((d) => d.sessions.length), [1, 0], "the first thread's dictation listens")
  await startRealtimeSession(noCredentials, { id: two, send() {}, stop() {} })
  assert.deepEqual(dictations.map((d) => d.sessions.length), [1, 1], "then the second's, the first's call ended")
  assert.ok(dictations[0].sessions[0].cancelled, "the first call stopped listening")
  assert.equal(voiceStore.getState().thread?.id, two)
})

// Credentials the test hands over (or refuses) when it likes.
const held = () => {
  let give: (v: object) => void = () => {}
  let refuse: (e: Error) => void = () => {}
  const credentials = () => new Promise<object>((ok, no) => ((give = ok), (refuse = no)))
  return { credentials, give: () => give({}), refuse: () => refuse(new Error("no token")) }
}

test("a call replaced while it starts goes no further: given its credentials late, it never listens", async () => {
  const one = fakeThread()
  const two = fakeThread()
  const dictations = [fakeDictation(), fakeDictation()]
  const ends = [one, two].map((thread, i) =>
    dictationCall({ thread: thread as never, steer: async () => false, dictation: dictations[i] as never, speech: fakeSpeech() as never, interruption: false }),
  )
  end = () => ends.forEach((e) => e())
  const first = held()
  const starting = startRealtimeSession(first.credentials, callFor(one))
  await startRealtimeSession(noCredentials, callFor(two))
  first.give()
  await starting
  assert.deepEqual(dictations.map((d) => d.sessions.length), [0, 1], "only the second call listens")
  assert.equal(voiceStore.getState().thread?.id, two)
})

test("a replaced call's refused credentials leave the call after it as it is", async () => {
  const page = pageSession()
  const first = held()
  const starting = startRealtimeSession(first.credentials, { id: {}, send() {}, stop() {} })
  const b = { id: {}, send() {}, stop() {} }
  await startRealtimeSession(noCredentials, b)
  first.refuse()
  await starting
  assert.equal(voiceStore.getState().thread, b)
  assert.equal(voiceStore.getState().realtimeStatus, "connected")
  assert.deepEqual(toasts, [], "no toast for a call nobody waits on")
  await stopRealtimeSession()
  page.unregister()
})

test("what a replaced call's session reports late (its teardown's disconnect) doesn't reach the call after it", async () => {
  const page = pageSession()
  await startRealtimeSession(noCredentials, { id: {}, send() {}, stop() {} })
  const first = page.call()
  const b = { id: {}, send() {}, stop() {} }
  await startRealtimeSession(noCredentials, b)
  first.status("disconnected")
  first.mode("agent-speaking")
  assert.deepEqual([voiceStore.getState().thread, voiceStore.getState().realtimeStatus, voiceStore.getState().realtimeMode], [b, "connected", "idle"])
  assert.equal(await first.tools.message({ text: "Late." }), "error (the call is over)")
  await stopRealtimeSession()
  page.unregister()
})

test("a cue held for a pause in one call is never sent in the next", async () => {
  const sent: string[] = []
  const calls: CallHandle[] = []
  const unregister = registerVoiceSession({
    startSession: async (_config: object, call: CallHandle) => (calls.push(call), call.status("connected"), null),
    endSession: async () => {},
    sendTextMessage: (text: string) => void sent.push(text),
    sendContextualUpdate() {},
    getVolume: () => 0,
    setMicMuted() {},
    setAudioMuted() {},
  })
  await startRealtimeSession(noCredentials, { id: {}, send() {}, stop() {} })
  calls[0].mode("user-speaking")
  voiceHooks.onInputNeeded() // held: someone is speaking
  await startRealtimeSession(noCredentials, { id: {}, send() {}, stop() {} })
  calls[1].mode("user-speaking")
  calls[1].mode("idle") // the pause the held cue waited for, in the next call
  assert.deepEqual(sent, [])
  await stopRealtimeSession()
  unregister()
})

// A page session that waits where the test says (its microphone, its teardown) and counts what it started.
const waitingSession = () => {
  const gates = { mic: Promise.resolve() as Promise<void>, teardown: Promise.resolve() as Promise<void> }
  const started: object[] = []
  const unregister = registerVoiceSession({
    startSession: async (_config: object, call: CallHandle) => {
      await gates.mic
      if (!call.live()) return null
      started.push(call)
      call.status("connected")
      return null
    },
    endSession: () => gates.teardown,
    sendTextMessage() {},
    sendContextualUpdate() {},
    getVolume: () => 0,
    setMicMuted() {},
    setAudioMuted() {},
  })
  return { gates, started, unregister }
}
const gate = () => {
  let open = () => {}
  const p = new Promise<void>((ok) => (open = ok))
  return { p, open }
}

test("a call stopped while it starts never connects", async () => {
  const page = pageSession() // connects whenever it is started
  const first = held()
  const starting = startRealtimeSession(first.credentials, { id: {}, send() {}, stop() {} })
  await stopRealtimeSession()
  first.give()
  await starting
  assert.deepEqual([page.calls.started, voiceStore.getState().realtimeStatus, voiceStore.getState().thread], [0, "disconnected", null])
  page.unregister()
})

test("starts overtaking each other: the last is the call, an earlier one waiting on a teardown never starts", async () => {
  const page = waitingSession()
  const a = { id: {}, send() {}, stop() {} }
  const b = { id: {}, send() {}, stop() {} }
  const c = { id: {}, send() {}, stop() {} }
  await startRealtimeSession(noCredentials, a)
  const teardown = gate()
  page.gates.teardown = teardown.p
  const startingB = startRealtimeSession(noCredentials, b) // waits on A's teardown
  page.gates.teardown = Promise.resolve()
  const startingC = startRealtimeSession(noCredentials, c) // B never started; C waits on A's teardown too
  teardown.open()
  await Promise.all([startingB, startingC])
  assert.equal(voiceStore.getState().thread, c)
  assert.deepEqual(page.started.length, 2, "A and C started; B never did")
  await stopRealtimeSession()
  page.unregister()
})

test("a session asked for the microphone after its call was stopped starts nothing (CallHandle.live)", async () => {
  const page = waitingSession()
  const mic = gate()
  page.gates.mic = mic.p
  const starting = startRealtimeSession(noCredentials, { id: {}, send() {}, stop() {} })
  await task()
  await stopRealtimeSession()
  mic.open()
  await starting
  assert.equal(page.started.length, 0)
  page.unregister()
})

test("a session that fails to start says so in a toast, whatever it reported first", async () => {
  const unregister = registerVoiceSession({
    startSession: async (_config: object, call: CallHandle) => {
      call.status("error")
      throw new Error("Permission denied")
    },
    endSession: async () => {},
    sendTextMessage() {},
    sendContextualUpdate() {},
    getVolume: () => 0,
    setMicMuted() {},
    setAudioMuted() {},
  })
  await startRealtimeSession(noCredentials, { id: {}, send() {}, stop() {} })
  assert.deepEqual(toasts, ["Voice chat couldn't start"])
  assert.equal(voiceStore.getState().thread, null)
  unregister()
})

test("words whose steer comes back refused after the call ended go nowhere", async () => {
  const thread = fakeThread()
  thread.set(true, user("u1", "Go."), answer("a1", "running", ""))
  let refuse: (steered: boolean) => void = () => {}
  let live = true
  sendToThread(thread as never, () => new Promise<boolean>((ok) => (refuse = ok)), "Late words.", () => live)
  live = false // the call ended, or another thread was opened, while the steer was on its way
  refuse(false)
  await task()
  assert.deepEqual(thread.appended, [])
})

test("a chat's voice gone while its call starts starts nothing", async () => {
  const thread = fakeThread()
  const dictation = fakeDictation()
  const stop = dictationCall({ thread: thread as never, steer: async () => false, dictation: dictation as never, speech: fakeSpeech() as never, interruption: false })
  const first = held()
  const starting = startRealtimeSession(first.credentials, callFor(thread))
  await task() // the start asks for its credentials
  stop() // DictationVoice unmounted
  first.give()
  await starting
  assert.equal(dictation.sessions.length, 0, "nothing listens")
})

test("with its own AI, words whose steer comes back refused after the call ended and another began go nowhere", async () => {
  let refuse: (steered: boolean) => void = () => {}
  const { thread, mic } = await call({ steer: () => new Promise<boolean>((ok) => (refuse = ok)) })
  mic().start()
  thread.set(true, user("u1", "Go."), answer("a1", "running", ""))
  mic().hear("Late words.", true) // sent into the running turn: the steer is on its way
  await stopRealtimeSession()
  await startRealtimeSession(noCredentials, callFor(thread)) // a new call, same thread
  refuse(false)
  await task()
  assert.deepEqual(thread.appended, [])
})

test("stopping a call by its token leaves a call begun since", async () => {
  const page = pageSession()
  await startRealtimeSession(noCredentials, { id: {}, send() {}, stop() {} })
  const first = currentCall()
  const b = { id: {}, send() {}, stop() {} }
  await startRealtimeSession(noCredentials, b)
  await stopCall(first!) // a remount's late end, for the call it saw
  assert.deepEqual([voiceStore.getState().thread, voiceStore.getState().realtimeStatus], [b, "connected"])
  await stopRealtimeSession()
  page.unregister()
})

test("a call replaced before its session started doesn't end the page session again", async () => {
  let ends = 0
  const teardown = gate()
  const unregister = registerVoiceSession({ ...pageLike(() => {}), endSession: () => (ends++, ends === 1 ? teardown.p : Promise.resolve()) })
  await startRealtimeSession(noCredentials, { id: {}, send() {}, stop() {} }) // A, connected
  const startingB = startRealtimeSession(noCredentials, { id: {}, send() {}, stop() {} }) // ends A, waits on its teardown
  const c = { id: {}, send() {}, stop() {} }
  let cStarted = false
  const startingC = startRealtimeSession(noCredentials, c).then(() => (cStarted = true)) // B never started: nothing to end
  await task()
  assert.equal(cStarted, false, "C waits for A's session to let go")
  teardown.open()
  await Promise.all([startingB, startingC])
  assert.deepEqual([ends, voiceStore.getState().thread, voiceStore.getState().realtimeStatus], [1, c, "connected"])
  await stopRealtimeSession()
  unregister()
})

test("a session that cannot connect after its start returned says so, and the call ends", async () => {
  let handle: CallHandle | undefined
  const unregister = registerVoiceSession({ ...pageLike(() => {}), startSession: async (_config: object, call: CallHandle) => ((handle = call), call.status("connecting"), null) })
  await startRealtimeSession(noCredentials, { id: {}, send() {}, stop() {} })
  handle!.failed(new Error("connection refused"))
  assert.deepEqual([toasts, voiceStore.getState().thread, voiceStore.getState().realtimeStatus], [["Voice chat couldn't start"], null, "disconnected"])
  unregister()
})

// A page session's methods, ending as the test says.
function pageLike(onEnd: () => void) {
  return {
    startSession: async (_config: object, call: CallHandle) => (call.status("connected"), null),
    endSession: async () => onEnd(),
    sendTextMessage() {},
    sendContextualUpdate() {},
    getVolume: () => 0,
    setMicMuted() {},
    setAudioMuted() {},
  }
}

test("stopRealtimeSession as a click handler hangs up: the event is not a call to spare", async () => {
  const page = pageSession()
  await startRealtimeSession(noCredentials, { id: {}, send() {}, stop() {} })
  await (stopRealtimeSession as (event: unknown) => Promise<void>)({ type: "click" })
  assert.equal(voiceStore.getState().realtimeStatus, "disconnected")
  page.unregister()
})

test("two parts drawing the same chat's voice: the one left still takes its call", async () => {
  const thread = {}
  const started: string[] = []
  const as = (name: string) => ({ ...pageLike(() => {}), startSession: async (_config: object, call: CallHandle) => (started.push(name), call.status("connected"), null) })
  const offOrb = registerVoiceSession(as("orb"), thread)
  const offWindow = registerVoiceSession(as("window"), thread)
  offWindow() // the chat window closed
  await startRealtimeSession(noCredentials, { id: thread, send() {}, stop() {} })
  assert.deepEqual(started, ["orb"])
  await stopRealtimeSession()
  offOrb()
})

test("a session that never says it has ended holds the next call a moment, not for good", { timeout: 10000 }, async () => {
  let started = 0
  const unregister = registerVoiceSession({
    ...pageLike(() => {}),
    startSession: async (_config: object, call: CallHandle) => (started++, call.status("connected"), null),
    endSession: () => new Promise<void>(() => {}), // never ends
  })
  await startRealtimeSession(noCredentials, { id: {}, send() {}, stop() {} })
  const at = Date.now()
  await startRealtimeSession(noCredentials, { id: {}, send() {}, stop() {} })
  assert.equal(started, 2)
  assert.ok(Date.now() - at < 5000, "within the wait's bound")
  await stopRealtimeSession()
  unregister()
})

test("a session that throws as it ends doesn't stop the next call", async () => {
  let started = 0
  const unregister = registerVoiceSession({
    ...pageLike(() => {}),
    startSession: async (_config: object, call: CallHandle) => (started++, call.status("connected"), null),
    endSession: () => {
      throw new Error("teardown failed")
    },
  })
  await startRealtimeSession(noCredentials, { id: {}, send() {}, stop() {} })
  await startRealtimeSession(noCredentials, { id: {}, send() {}, stop() {} })
  assert.deepEqual([started, voiceStore.getState().realtimeStatus], [2, "connected"])
  await stopRealtimeSession()
  unregister()
})

test("each registration is removed by itself alone, once", async () => {
  const thread = {}
  const started: string[] = []
  const as = (name: string) => ({ ...pageLike(() => {}), startSession: async (_config: object, call: CallHandle) => (started.push(name), call.status("connected"), null) })
  const a = as("a")
  const offA1 = registerVoiceSession(a, thread)
  const offB = registerVoiceSession(as("b"), thread)
  const offA2 = registerVoiceSession(a, thread) // the same session again: another registration
  offA1()
  offA1() // twice: nothing more
  await startRealtimeSession(noCredentials, { id: thread, send() {}, stop() {} })
  assert.deepEqual(started, ["a"], "the later registration of a is still the one in use")
  await stopRealtimeSession()
  offA2()
  offB()
})
