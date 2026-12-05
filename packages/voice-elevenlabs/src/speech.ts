// ElevenLabs speech as assistant-ui's SpeechSynthesisAdapter: assistant-ui's CustomTTSAdapter
// (apps/docs/content/docs/guides/speech.mdx, "Custom adapter"), with these changes:
// - the body is ElevenLabs' text-to-speech request, the text made speakable first (@harness-ui/voice spokenText),
//   to a host route that adds the key and the voice (examples/host POST /voice/speech, which passes the query on);
// - the audio plays as it streams: ElevenLabs' /stream answers raw PCM (output_format pcm_16000, appbox's rate), each
//   chunk handed as it arrives to @elevenlabs/client's own player, the audioConcatProcessor worklet its conversations
//   play agent audio through (dist/platform/web/output.js: setFormat once, then each chunk as a "buffer"; it says
//   "process" finished when it has nothing left to play), loaded from where the app serves it (workletUrl: the
//   package's worklets/audioConcatProcessor.js);
// - utterances play one after another in the order they were asked for, each made as soon as it is asked for, as Open
//   WebUI's call does (CallOverlay.svelte@0666e59d2: chatEventHandler fetches each sentence's audio as it arrives,
//   monitorAndPlayAudio plays them in order with 200 ms between): one is downloaded at a time (ElevenLabs limits
//   concurrent requests), and its audio waits until the one before it has played;
// - it plays through Web Audio, the worklet connected to the speakers, rather than an <audio> element: Chrome's echo
//   cancellation removes the page's own voice from a call's microphone for Web Audio playback, not for an <audio>
//   element (measured on a MacBook: 0 of 4 heard back with Web Audio, 2 of 2 heard back with <audio>).
import type { SpeechSynthesisAdapter } from "@assistant-ui/react"
import { spokenText } from "@harness-ui/voice"

const SAMPLE_RATE = 16000
// The name the worklet registers itself under in @elevenlabs/client 1.37.1 (worklets/audioConcatProcessor.js).
const PROCESSOR = "audioConcatProcessor@e5742d9d56cdbf62"
const QUANTUM = 128 // the samples an AudioWorklet renders at a time (Web Audio's render quantum)

export class ElevenLabsSpeechAdapter implements SpeechSynthesisAdapter {
  private apiUrl: string
  private workletUrl: string
  private modelId: string
  // The utterance asked for last: when its download is done, and when it is over (true if it played).
  private last: { downloaded: Promise<void>; over: Promise<boolean> } = {
    downloaded: Promise.resolve(),
    over: Promise.resolve(false),
  }

  constructor({ apiUrl, workletUrl, modelId = "eleven_flash_v2_5" }: { apiUrl: string; workletUrl: string; modelId?: string }) {
    this.apiUrl = apiUrl
    this.workletUrl = workletUrl
    this.modelId = modelId
  }

  speak(text: string): SpeechSynthesisAdapter.Utterance {
    const subscribers = new Set<() => void>()
    let status: SpeechSynthesisAdapter.Status = { type: "starting" }
    // Made at the utterance's turn, not before: a waiting utterance holds bytes, not an AudioContext (Chrome on
    // Android caps open audio outputs at 10, as CallOverlay notes).
    let context: AudioContext | undefined
    const aborted = new AbortController()
    const before = this.last
    let downloaded = () => {}
    let over: (played: boolean) => void = () => {}
    this.last = {
      downloaded: new Promise<void>((resolve) => (downloaded = resolve)),
      over: new Promise<boolean>((resolve) => (over = resolve)),
    }

    // Read afresh after each await: cancel() may have ended it meanwhile.
    const ended = () => status.type === "ended"
    const notify = () => {
      for (const cb of subscribers) cb()
    }
    const finish = (reason: "finished" | "cancelled" | "error", error?: unknown) => {
      if (status.type === "ended") return
      status = { type: "ended", reason, error }
      downloaded()
      over(reason === "finished")
      aborted.abort()
      void context?.close()
      notify()
    }

    // Its audio as it downloads: held until its turn, then handed to the worklet as it comes.
    let held: ArrayBuffer[] | null = []
    let worklet: AudioWorkletNode | undefined
    // It has played when the worklet runs dry after starting its last chunk: chunks are numbered as MediaDeviceOutput
    // numbers them (output.js playAudio's chunkId, the worklet's "chunk_start"), so running dry before its audio came,
    // or in a gap between chunks, isn't taken for its end. The last chunk is one render quantum of silence, sent when
    // the download is in: the worklet says "process" only when a quantum ends in the other state than the one before
    // (playing, dry), so after any chunk that long it says it ran dry, whatever came before; after a shorter one that
    // found it dry it says nothing.
    let received = false // the whole download is in
    let lastChunk = 0 // the number of the last chunk sent to the worklet
    let playing = 0 // the chunk the worklet last started
    const send = (buffer: ArrayBuffer) => {
      if (!worklet) return void held?.push(buffer)
      worklet.port.postMessage({ type: "buffer", buffer, chunkId: ++lastChunk }, [buffer])
      if (status.type !== "starting") return
      status = { type: "running" } // running once its first audio is handed to the player, not while awaited
      notify()
    }

    // Its turn: once the utterance before it is over, 200 ms after one that played (monitorAndPlayAudio's wait).
    const turn = async () => {
      const previousPlayed = await before.over
      if (previousPlayed) await new Promise((resolve) => setTimeout(resolve, 200))
      if (ended()) return
      context = new AudioContext({ sampleRate: SAMPLE_RATE })
      // A context made outside a gesture may start suspended (Safari): resumed as MediaDeviceOutput.create resumes its
      // own (@elevenlabs/client dist/platform/web/output.js), else the utterance would never play nor end.
      await Promise.all([context.audioWorklet.addModule(this.workletUrl), context.resume()])
      if (ended()) return
      const node = new AudioWorkletNode(context, PROCESSOR)
      node.port.postMessage({ type: "setFormat", format: "pcm", sampleRate: SAMPLE_RATE })
      node.port.onmessage = ({ data }) => {
        if (data.type === "chunk_start") playing = data.chunkId
        if (data.type === "process" && data.finished && received && playing === lastChunk) finish("finished")
      }
      node.connect(context.destination)
      worklet = node
      const waiting = held ?? []
      held = null
      waiting.forEach(send)
    }

    // Its download: one at a time (ElevenLabs limits concurrent requests), as soon as the one before is downloaded.
    const download = async () => {
      await before.downloaded
      if (ended()) return
      const res = await fetch(`${this.apiUrl}?output_format=pcm_${SAMPLE_RATE}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: spokenText(text), model_id: this.modelId }),
        signal: aborted.signal,
      })
      if (!res.ok || !res.body) throw new Error(`speech: ${res.status}`)
      const reader = res.body.getReader()
      let odd: number | undefined // a 16-bit sample split across two chunks
      for (;;) {
        const { done, value } = await reader.read()
        if (done || ended()) break
        let bytes = value
        if (odd !== undefined) {
          bytes = new Uint8Array(value.length + 1)
          bytes[0] = odd
          bytes.set(value, 1)
        }
        odd = bytes.length % 2 ? bytes[bytes.length - 1] : undefined
        const samples = bytes.slice(0, bytes.length - (bytes.length % 2))
        if (samples.length) send(samples.buffer)
      }
      if (ended()) return
      downloaded()
      send(new ArrayBuffer(QUANTUM * 2))
      received = true
    }

    const fail = (err: unknown) => finish(aborted.signal.aborted ? "cancelled" : "error", err)
    turn().catch(fail)
    download().catch(fail)

    return {
      get status() {
        return status
      },
      cancel: () => finish("cancelled"),
      subscribe: (cb) => {
        subscribers.add(cb)
        return () => subscribers.delete(cb)
      },
    }
  }
}
