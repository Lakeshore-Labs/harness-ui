// ElevenLabsScribeAdapter (src/scribe.ts) against fakes: MicVAD as a microphone the test speaks into (its frames and
// speech events, in the order vad-web's FrameProcessor gives them: the frame, then what it started or ended), the
// host's token route, and a WebSocket under @elevenlabs/client's own Scribe connection, so what the test reads is what
// ElevenLabs would be sent.
import assert from "node:assert/strict"
import { afterEach, beforeEach, mock, test } from "node:test"
import { MicVAD } from "@ricky0123/vad-web"
import { CommitStrategy, ElevenLabsScribeAdapter } from "../src/scribe.ts"

const task = () => new Promise((resolve) => setImmediate(resolve))
const settle = async () => {
  for (let i = 0; i < 10; i++) await task()
}

// The microphone: MicVAD.new's options are the adapter's callbacks.
type Mic = { started: boolean; destroyed: boolean; frame: () => number; speechStart: () => void; realStart: () => void; speechEnd: () => void; misfire: () => void }
let mics: Mic[] = []
let micLoads: Promise<void> = Promise.resolve()
let micStarts = true
let frames = 0
let getStream: () => Promise<MediaStream> = async () => ({}) as MediaStream
const realMicVAD = MicVAD.new
const fakeMicVAD = async (options: {
  onFrameProcessed: (probabilities: unknown, frame: Float32Array) => void
  onSpeechStart: () => void
  onSpeechRealStart: () => void
  onSpeechEnd: (audio: Float32Array) => void
  onVADMisfire: () => void
  getStream: () => Promise<MediaStream>
}) => {
  getStream = options.getStream
  await micLoads
  const mic: Mic = {
    started: false,
    destroyed: false,
    // A frame of v6's 512 samples, each the frame's number, which is returned.
    frame: () => {
      options.onFrameProcessed({}, new Float32Array(512).fill((++frames + 0.5) / 32767))
      return frames
    },
    speechStart: () => options.onSpeechStart(),
    realStart: () => options.onSpeechRealStart(),
    speechEnd: () => options.onSpeechEnd(new Float32Array()),
    misfire: () => options.onVADMisfire(),
  }
  mics.push(mic)
  return {
    // A start that fails does so after opening the microphone, as vad-web's can (its worklet not loaded), which
    // leaves the microphone open.
    start: async () => {
      if (!micStarts) {
        await options.getStream()
        throw new Error("no worklet")
      }
      mic.started = true
    },
    // As vad-web 0.0.31's destroy: a MicVAD never started throws, and releases nothing.
    destroy: async () => {
      if (!mic.started) throw new Error("MicVAD has null stream, audio context, or processor adapter")
      mic.destroyed = true
    },
  }
}

// ElevenLabs' side of a Scribe connection.
class FakeSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  readyState = FakeSocket.CONNECTING
  url: URL
  sent: { audio_base_64: string; commit: boolean }[] = []
  private listeners: Record<string, ((event: unknown) => void)[]> = {}
  constructor(url: string) {
    this.url = new URL(url)
    sockets.push(this)
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    ;(this.listeners[type] ??= []).push(listener)
  }
  private emit(type: string, event: unknown = {}) {
    for (const listener of this.listeners[type] ?? []) listener(event)
  }
  send(text: string) {
    this.sent.push(JSON.parse(text))
  }
  close() {
    this.over(1000)
  }
  // The server's side.
  start() {
    this.readyState = FakeSocket.OPEN
    this.emit("open")
    this.says({ message_type: "session_started", session_id: "s" })
  }
  says(message: object) {
    this.emit("message", { data: JSON.stringify(message) })
  }
  over(code: number) {
    if (this.readyState === FakeSocket.CLOSED) return
    this.readyState = FakeSocket.CLOSED
    this.emit("close", { code, reason: "", wasClean: true })
  }
  // The frames it was sent, by number, and "commit" for each commit.
  get heard() {
    return this.sent.map((message) => (message.commit ? "commit" : Buffer.from(message.audio_base_64, "base64").readInt16LE(0)))
  }
}
let sockets: FakeSocket[] = []
let tokens = 0
let tokenStatus = 200

beforeEach(() => {
  mics = []
  micLoads = Promise.resolve()
  micStarts = true
  frames = 0
  sockets = []
  tokens = 0
  tokenStatus = 200
  mock.method(console, "error", () => {})
  mock.method(console, "log", () => {})
  Object.assign(MicVAD, { new: fakeMicVAD })
  Object.assign(globalThis, {
    WebSocket: FakeSocket,
    fetch: async (url: string, init: { method: string }) => {
      assert.deepEqual([url, init.method], ["/voice/scribe-token", "POST"])
      return { ok: tokenStatus === 200, statusText: String(tokenStatus), json: async () => ({ token: `token-${++tokens}` }) }
    },
  })
})
afterEach(() => {
  mock.restoreAll()
  mock.timers.reset()
  Object.assign(MicVAD, { new: realMicVAD })
})

// A session that is listening, with what it tells its caller.
const listen = async () => {
  const session = new ElevenLabsScribeAdapter({
    tokenEndpoint: "/voice/scribe-token",
    vadAssetPath: "/assets/",
    onnxWasmPath: "/assets/",
    commitStrategy: CommitStrategy.VAD,
    vadSilenceThresholdSecs: 0.4,
    enableLogging: false,
  }).listen()
  const told: unknown[] = []
  session.onSpeechStart(() => told.push("start"))
  session.onSpeech((result) => told.push(result))
  session.onSpeechEnd((result) => told.push({ end: result.transcript }))
  await settle()
  return { session, told, mic: mics[0] }
}
// Someone speaks: silence, then speech over these many frames, confirmed at once (MicVAD's onSpeechRealStart). The
// frames that should reach Scribe are returned.
const speak = (mic: Mic, speech: number) => {
  mic.frame()
  const first = mic.frame() // the frame speech is found in: processed, then the start
  mic.speechStart()
  mic.realStart()
  const heard = [first - 1, first]
  for (let i = 1; i < speech; i++) heard.push(mic.frame())
  return heard
}

test("it runs once the microphone does, and while no one speaks nothing is asked of ElevenLabs", async () => {
  const { session, told, mic } = await listen()
  assert.deepEqual(session.status, { type: "running" })
  assert.deepEqual(told, ["start"])
  assert.equal(mic.started, true)
  for (let i = 0; i < 100; i++) mic.frame()
  await settle()
  assert.equal(tokens, 0)
  assert.equal(sockets.length, 0)
})

test("speech opens a connection at once, and once confirmed Scribe is sent the frames from before it to its end, then a commit", async () => {
  const { mic } = await listen()
  for (let i = 0; i < 100; i++) mic.frame() // silence, of which MicVAD's preSpeechPadMs is kept (800 ms: 25 frames, to the one speech is found in)
  const first = mic.frame()
  mic.speechStart() // not yet confirmed: a connection is opened, nothing sent
  await settle()
  assert.equal(tokens, 1)
  const socket = sockets[0]
  assert.equal(socket.url.pathname, "/v1/speech-to-text/realtime")
  assert.deepEqual(Object.fromEntries(socket.url.searchParams), {
    model_id: "scribe_v2_realtime",
    token: "token-1",
    commit_strategy: "vad",
    audio_format: "pcm_16000",
    vad_silence_threshold_secs: "0.4",
    enable_logging: "false",
  })
  const second = mic.frame() // said while it connects, before speech is confirmed: kept
  socket.start()
  assert.deepEqual(socket.heard, [])
  mic.realStart() // confirmed: what was kept goes
  const third = mic.frame()
  mic.speechEnd()
  mic.frame() // silence again
  const kept = Array.from({ length: 25 }, (_, i) => first - 24 + i)
  assert.deepEqual(socket.heard, [...kept, second, third, "commit"])
})

test("partial transcripts are passed on, a committed one is final, and a commit with no words ends the partial", async () => {
  const { session, told, mic } = await listen()
  speak(mic, 3)
  await settle()
  sockets[0].start()
  sockets[0].says({ message_type: "partial_transcript", text: "Hello" })
  sockets[0].says({ message_type: "committed_transcript", text: "Hello there." })
  sockets[0].says({ message_type: "partial_transcript", text: "Hm" })
  sockets[0].says({ message_type: "committed_transcript", text: "" })
  sockets[0].says({ message_type: "committed_transcript", text: "" }) // no partial to end
  assert.deepEqual(told.slice(1), [
    { transcript: "Hello", isFinal: false },
    { transcript: "Hello there.", isFinal: true },
    { transcript: "Hm", isFinal: false },
    { transcript: "", isFinal: true },
  ])
  assert.equal(session.status.type, "running")
})

test("a misfire (speech too short for MicVAD: a cough, a click) is sent nothing", async () => {
  const { mic } = await listen()
  mic.frame()
  mic.speechStart()
  mic.frame()
  await settle()
  sockets[0].start()
  mic.misfire()
  for (let i = 0; i < 40; i++) mic.frame()
  assert.deepEqual(sockets[0].heard, [])
  const heard = speak(mic, 2) // then real speech: the frames kept before it are the latest, not the misfire's
  mic.speechEnd()
  assert.deepEqual(sockets[0].heard.slice(-3), [...heard, "commit"].slice(-3))
})

test("a connection ElevenLabs closes is over, not the call: the next speech opens another", async () => {
  const { session, told, mic } = await listen()
  speak(mic, 2)
  await settle()
  sockets[0].start()
  sockets[0].says({ message_type: "partial_transcript", text: "Hel" })
  mic.speechEnd()
  sockets[0].over(1000) // as ElevenLabs closes an idle one
  assert.deepEqual(told.slice(1), [
    { transcript: "Hel", isFinal: false },
    { transcript: "", isFinal: true },
  ])
  assert.equal(session.status.type, "running")
  const heard = speak(mic, 2)
  await settle()
  assert.equal(tokens, 2)
  sockets[1].start()
  mic.speechEnd()
  assert.deepEqual(sockets[1].heard, [...heard, "commit"])
})

test("an error that isn't the account's ends the connection, not the call", async () => {
  const { session, told, mic } = await listen()
  speak(mic, 2)
  await settle()
  sockets[0].start()
  sockets[0].says({ message_type: "transcriber_error", error: "failed" })
  assert.equal(sockets[0].readyState, FakeSocket.CLOSED)
  assert.equal(session.status.type, "running")
  assert.deepEqual(told, ["start"])
  const next = mic.frame() // still speaking: goes to a new connection
  await settle()
  sockets[1].start()
  assert.deepEqual(sockets[1].heard, [next])
})

test("audio sent as a socket closes waits for the next connection", async () => {
  const { mic } = await listen()
  const heard = speak(mic, 2)
  await settle()
  sockets[0].start()
  assert.deepEqual(sockets[0].heard, heard)
  sockets[0].readyState = FakeSocket.CLOSING // the client's send throws
  const late = mic.frame()
  mic.speechEnd()
  await settle()
  sockets[1].start()
  assert.deepEqual(sockets[1].heard, [late, "commit"])
})

for (const type of ["auth_error", "quota_exceeded", "unaccepted_terms"])
  test(`ElevenLabs' ${type} ends the call`, async () => {
    const { session, told, mic } = await listen()
    speak(mic, 2)
    await settle()
    sockets[0].start()
    sockets[0].says({ message_type: "committed_transcript", text: "Hello." })
    sockets[0].says({ message_type: type, error: "no" })
    assert.deepEqual(session.status, { type: "ended", reason: "error" })
    assert.deepEqual(told.at(-1), { end: "Hello." })
    assert.equal(mic.destroyed, true)
    assert.equal(sockets[0].readyState, FakeSocket.CLOSED)
    mic.frame() // a frame MicVAD still had
    await settle()
    assert.equal(sockets.length, 1)
  })

test("a refused token ends the call", async () => {
  const { session, told, mic } = await listen()
  tokenStatus = 404 // a server without the voice routes
  speak(mic, 2)
  await settle()
  assert.deepEqual(session.status, { type: "ended", reason: "error" })
  assert.deepEqual(told.at(-1), { end: "" })
  assert.equal(mic.destroyed, true)
  assert.equal(sockets.length, 0)
})

test("a microphone that can't start ends the call and is released", async () => {
  micStarts = false
  const track = { readyState: "live", stop: () => void (track.readyState = "ended") }
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [track] }) } })
  const { session, told } = await listen()
  delete (navigator as { mediaDevices?: unknown }).mediaDevices
  assert.deepEqual(session.status, { type: "ended", reason: "error" })
  assert.deepEqual(told, [{ end: "" }])
  assert.equal(track.readyState, "ended")
})

test("cancel releases the microphone and the connection and tells no one", async () => {
  const { session, told, mic } = await listen()
  speak(mic, 2)
  await settle()
  sockets[0].start()
  session.cancel()
  assert.deepEqual(session.status, { type: "ended", reason: "cancelled" })
  assert.deepEqual(told, ["start"])
  assert.equal(mic.destroyed, true)
  assert.equal(sockets[0].readyState, FakeSocket.CLOSED)
})

test("cancelled while the microphone loads, it is never started", async () => {
  let loaded!: () => void
  micLoads = new Promise((resolve) => (loaded = resolve))
  const { session, told } = await listen()
  session.cancel()
  loaded()
  await settle()
  assert.equal(mics[0].started, false)
  assert.deepEqual(told, [])
})

test("cancelled while the token is fetched, no connection is opened", async () => {
  const { session, mic } = await listen()
  speak(mic, 2)
  session.cancel()
  await settle()
  assert.equal(tokens, 1)
  assert.equal(sockets.length, 0)
})

test("stop commits what was said, waits for its transcript and ends with all of it", async () => {
  const { session, told, mic } = await listen()
  speak(mic, 2)
  await settle()
  sockets[0].start()
  sockets[0].says({ message_type: "committed_transcript", text: "One." })
  mock.timers.enable({ apis: ["setTimeout"] })
  const stopped = session.stop()
  assert.equal(sockets[0].heard.at(-1), "commit")
  sockets[0].says({ message_type: "committed_transcript", text: "Two." })
  mock.timers.tick(500)
  await stopped
  assert.deepEqual(session.status, { type: "ended", reason: "stopped" })
  assert.deepEqual(told.at(-1), { end: "One. Two." })
  assert.equal(mic.destroyed, true)
})

test("stop on a socket that is closing still ends and releases the microphone", async () => {
  const { session, mic } = await listen()
  speak(mic, 2)
  await settle()
  sockets[0].start()
  sockets[0].readyState = FakeSocket.CLOSING
  mock.timers.enable({ apis: ["setTimeout"] })
  const stopped = session.stop().catch((error) => error)
  mock.timers.tick(500)
  assert.equal(await stopped, undefined)
  assert.deepEqual(session.status, { type: "ended", reason: "stopped" })
  assert.equal(mic.destroyed, true)
})

test("paused, speech that begins isn't sent; speech under way goes on to its end", async () => {
  const { session, mic } = await listen()
  const heard = speak(mic, 2)
  await settle()
  sockets[0].start()
  ;(session as unknown as { pause(paused: boolean): void }).pause(true)
  const more = mic.frame() // under way: still sent
  mic.speechEnd()
  mic.speechStart() // begins while paused
  mic.realStart()
  mic.frame()
  mic.speechEnd()
  assert.deepEqual(sockets[0].heard, [...heard, more, "commit"])
})

test("connections that keep failing end the dictation after maxFailures in a row", async () => {
  const { session, mic } = await listen()
  speak(mic, 2) // speaking on: each failed connection is followed by another for the next frame
  for (let i = 0; i < 3; i++) {
    await settle()
    sockets[i].start()
    sockets[i].says({ message_type: "rate_limited", error: "slow down" })
    if (i < 2) assert.equal(session.status.type, "running", `still running after ${i + 1} failure(s)`)
    mic.frame()
  }
  assert.deepEqual(session.status, { type: "ended", reason: "error" })
})

test("the microphone opened is the one chosen (deviceId, read each time), with MicVAD's own constraints", async () => {
  const asked: unknown[] = []
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async (c: unknown) => (asked.push(c), {}) } })
  const chosen: { id?: string } = {}
  const session = new ElevenLabsScribeAdapter({ tokenEndpoint: "/voice/scribe-token", vadAssetPath: "/assets/", onnxWasmPath: "/assets/", deviceId: () => chosen.id }).listen()
  await settle()
  await getStream()
  chosen.id = "usb-headset"
  await getStream()
  const vad = { channelCount: 1, echoCancellation: true, autoGainControl: true, noiseSuppression: true }
  assert.deepEqual(asked, [{ audio: vad }, { audio: { ...vad, deviceId: { ideal: "usb-headset" } } }])
  session.cancel()
  delete (navigator as { mediaDevices?: unknown }).mediaDevices
})
