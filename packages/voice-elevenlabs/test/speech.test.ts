// ElevenLabsSpeechAdapter (src/speech.ts) against fakes: the host's speech route as a stream the test feeds, and Web
// Audio as a page would have it, with @elevenlabs/client's own player worklet (worklets/audioConcatProcessor.js) run
// here one render quantum at a time, its messages reaching the page each in a task of its own, as a MessagePort's do.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire, registerHooks } from "node:module"
import { afterEach, beforeEach, mock, test } from "node:test"

// @harness-ui/voice's index has the call's React components, which node doesn't load; the adapter takes spokenText.
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "@harness-ui/voice"
      ? { url: new URL("../../voice/src/spoken.ts", import.meta.url).href, shortCircuit: true }
      : next(specifier, context),
})
const { ElevenLabsSpeechAdapter } = await import("../src/speech.ts")

const QUANTUM = 128 // samples the worklet renders at a time
const task = () => new Promise((resolve) => setImmediate(resolve))
const settle = async () => {
  for (let i = 0; i < 20; i++) await task()
}

// The worklet's code, run with the globals an AudioWorkletGlobalScope gives it.
const processors: Record<string, new () => Processor> = {}
type Processor = {
  port: { onmessage: (event: { data: unknown }) => void; postMessage: (data: unknown) => void }
  process: (inputs: unknown[], outputs: Float32Array[][]) => boolean
}
new Function(
  "AudioWorkletProcessor",
  "registerProcessor",
  "sampleRate",
  readFileSync(createRequire(import.meta.url).resolve("@elevenlabs/client/worklets/audioConcatProcessor.js"), "utf8"),
)(
  class {
    port = {}
  },
  (name: string, processor: new () => Processor) => (processors[name] = processor),
  16000,
)

// A page's AudioContext and AudioWorkletNode, as far as the adapter uses them.
class FakeAudioContext {
  closed = false
  resumed = false
  destination = {}
  audioWorklet = { addModule: async () => {} }
  resume() {
    this.resumed = true
    return Promise.resolve()
  }
  constructor() {
    contexts.push(this)
  }
  close() {
    this.closed = true
    return Promise.resolve()
  }
}
class FakeWorkletNode {
  context: FakeAudioContext
  processor: Processor
  toPage: unknown[] = []
  heard = 0 // samples of sound played
  port = {
    onmessage: (() => {}) as (event: { data: unknown }) => void,
    postMessage: (data: unknown) => this.processor.port.onmessage({ data }),
  }
  constructor(context: FakeAudioContext, name: string) {
    this.context = context
    this.processor = new processors[name]()
    this.processor.port.postMessage = (data) => this.toPage.push(data)
    players.push(this)
  }
  connect() {}
  // The audio thread renders, and the page then handles what the worklet said. Nothing plays once the context closes.
  async render(quanta = 1) {
    for (let i = 0; i < quanta && !this.context.closed; i++) {
      const output = new Float32Array(QUANTUM)
      this.processor.process([], [[output]])
      this.heard += output.filter((sample) => sample === LEVEL).length
    }
    for (const data of this.toPage.splice(0)) {
      this.port.onmessage({ data })
      await task()
    }
  }
}

// The speech route: each request's body is fed by the test.
// send: that many samples of sound, or these bytes.
type SpeechRequest = { url: string; text: string; aborted: boolean; send: (audio: number | Uint8Array) => void; end: () => void }
let contexts: FakeAudioContext[] = []
let players: FakeWorkletNode[] = []
let requests: SpeechRequest[] = []
let status = 200
// Sound: n samples of one level, as bytes and as the player puts it out.
const sound = (samples: number) => new Uint8Array(new Int16Array(samples).fill(1000).buffer)
const LEVEL = Math.fround(1000 / 32768)

beforeEach(() => {
  contexts = []
  players = []
  requests = []
  status = 200
  mock.timers.enable({ apis: ["setTimeout"] })
  Object.assign(globalThis, {
    AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeWorkletNode,
    fetch: async (url: string, init: { body: string; signal: AbortSignal }) => {
      let body!: ReadableStreamDefaultController<Uint8Array>
      const request: SpeechRequest = {
        url,
        text: JSON.parse(init.body).text,
        aborted: false,
        send: (audio) => body.enqueue(typeof audio === "number" ? sound(audio) : audio),
        end: () => body.close(),
      }
      init.signal.addEventListener("abort", () => {
        request.aborted = true
        body.error(init.signal.reason)
      })
      requests.push(request)
      return { ok: status === 200, status, body: new ReadableStream<Uint8Array>({ start: (c) => void (body = c) }) }
    },
  })
})
afterEach(() => mock.timers.reset())

const adapter = () => new ElevenLabsSpeechAdapter({ apiUrl: "/voice/speech", workletUrl: "/worklet.js" })

test("the text is sent speakable, and the audio asked for as raw PCM", async () => {
  adapter().speak("**Paris** is the capital.")
  await settle()
  assert.equal(requests[0].url, "/voice/speech?output_format=pcm_16000")
  assert.equal(requests[0].text, "Paris is the capital.")
})

test("its player's context is resumed, as one made outside a gesture starts suspended", async () => {
  adapter().speak("Hello.")
  await settle()
  assert.equal(contexts[0].resumed, true)
})

test("an utterance runs once its audio is handed to the player and finishes when all of it has played", async () => {
  const utterance = adapter().speak("Hello.")
  await settle()
  assert.equal(utterance.status.type, "starting")
  requests[0].send(QUANTUM * 4)
  await settle()
  assert.equal(utterance.status.type, "running")
  requests[0].send(QUANTUM * 4)
  requests[0].end()
  await settle()
  await players[0].render(7)
  assert.equal(utterance.status.type, "running", "its last quantum hasn't played yet")
  await players[0].render(4)
  assert.deepEqual(utterance.status, { type: "ended", reason: "finished", error: undefined })
  assert.equal(players[0].heard, QUANTUM * 8)
  assert.equal(contexts[0].closed, true)
})

// The player waits for audio from its start (the first utterance's is made before the download answers), and again
// whenever it plays faster than the audio comes. The worklet says it is playing again only after it says a chunk
// started, so the last chunk's start was taken for the utterance's end and its audio was cut.
test("audio that arrives whole after the player ran dry is played to its end", async () => {
  const utterance = adapter().speak("Done.")
  await settle()
  await players[0].render(2) // nothing to play yet
  requests[0].send(QUANTUM * 10)
  requests[0].end()
  await settle()
  await players[0].render(1)
  assert.equal(utterance.status.type, "running")
  await players[0].render(12)
  assert.equal(utterance.status.type, "ended")
  assert.equal(players[0].heard, QUANTUM * 10)
})

test("a last chunk shorter than a render quantum, after the player ran dry, still ends the utterance", async () => {
  const utterance = adapter().speak("Done.")
  await settle()
  requests[0].send(QUANTUM * 2)
  await settle()
  await players[0].render(4) // played, and dry again
  requests[0].send(10)
  requests[0].end()
  await settle()
  await players[0].render(4)
  assert.equal(utterance.status.type, "ended")
  assert.equal(players[0].heard, QUANTUM * 2 + 10)
})

test("a download with no audio finishes", async () => {
  const utterance = adapter().speak("…")
  await settle()
  requests[0].end()
  await settle()
  await players[0].render(4)
  assert.deepEqual(utterance.status, { type: "ended", reason: "finished", error: undefined })
})

test("a sample split across two chunks is put together", async () => {
  const utterance = adapter().speak("Hello.")
  await settle()
  const bytes = sound(QUANTUM * 2)
  requests[0].send(bytes.slice(0, 3))
  requests[0].send(bytes.slice(3, 300))
  requests[0].send(bytes.slice(300))
  requests[0].end()
  await settle()
  await players[0].render(5)
  assert.equal(utterance.status.type, "ended")
  assert.equal(players[0].heard, QUANTUM * 2)
})

test("a large chunk after a split sample is taken whole", async () => {
  const utterance = adapter().speak("Hello.")
  await settle()
  const bytes = sound(QUANTUM * 1024) // 256 KB
  requests[0].send(bytes.slice(0, 1))
  requests[0].send(bytes.slice(1))
  requests[0].end()
  await settle()
  await players[0].render(1024 + 3)
  assert.deepEqual(utterance.status, { type: "ended", reason: "finished", error: undefined })
  assert.equal(players[0].heard, QUANTUM * 1024)
})

test("utterances are downloaded one at a time and play in order, 200 ms apart", async () => {
  const speech = adapter()
  const first = speech.speak("One.")
  const second = speech.speak("Two.")
  await settle()
  assert.equal(requests.length, 1, "the second waits for the first's download")
  requests[0].send(QUANTUM * 2)
  requests[0].end()
  await settle()
  assert.equal(requests.length, 2)
  requests[1].send(QUANTUM * 2)
  requests[1].end()
  await settle()
  assert.equal(players.length, 1, "the second has no player until the first has played")
  assert.equal(second.status.type, "starting")
  await players[0].render(5)
  assert.equal(first.status.type, "ended")
  await settle()
  assert.equal(players.length, 1, "200 ms between them")
  mock.timers.tick(200)
  await settle()
  assert.equal(second.status.type, "running")
  await players[1].render(5)
  assert.deepEqual(second.status, { type: "ended", reason: "finished", error: undefined })
  assert.equal(players[1].heard, QUANTUM * 2)
})

test("cancel stops the download and the player, and the next utterance goes on at once", async () => {
  const speech = adapter()
  const first = speech.speak("One.")
  const second = speech.speak("Two.")
  const changes: string[] = []
  first.subscribe(() => changes.push(first.status.type))
  await settle()
  requests[0].send(QUANTUM * 2)
  await settle()
  first.cancel()
  await settle()
  assert.deepEqual(first.status, { type: "ended", reason: "cancelled", error: undefined })
  assert.deepEqual(changes, ["running", "ended"])
  assert.equal(requests[0].aborted, true)
  assert.equal(contexts[0].closed, true)
  assert.equal(requests.length, 2, "the second downloads")
  requests[1].send(QUANTUM)
  requests[1].end()
  await settle()
  assert.equal(second.status.type, "running", "no wait after one that didn't play")
})

test("an utterance cancelled while it waits never downloads or plays", async () => {
  const speech = adapter()
  speech.speak("One.")
  const second = speech.speak("Two.")
  await settle()
  second.cancel()
  requests[0].end()
  await settle()
  await players[0].render(4)
  mock.timers.tick(200)
  await settle()
  assert.equal(requests.length, 1)
  assert.equal(contexts.length, 1)
})

test("a refused request ends the utterance with the error, and the next one plays", async () => {
  const speech = adapter()
  status = 401
  const first = speech.speak("One.")
  await settle()
  assert.equal(first.status.type, "ended")
  assert.equal(first.status.type === "ended" && first.status.reason, "error")
  assert.match(String(first.status.type === "ended" && first.status.error), /speech: 401/)
  status = 200
  const second = speech.speak("Two.")
  await settle()
  requests[1].send(QUANTUM)
  await settle()
  assert.equal(second.status.type, "running")
})
