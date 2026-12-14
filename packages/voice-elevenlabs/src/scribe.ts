// ElevenLabs Scribe as assistant-ui's DictationAdapter: assistant-ui's
// examples/with-elevenlabs-scribe/lib/elevenlabs-scribe-adapter.ts@5cefd82 (MIT): its session, callbacks and
// transcript events as they were, with options passed through to @elevenlabs/client 1.37.1's Scribe.connect
// (filterBackgroundAudio, vadSilenceThresholdSecs, enableLogging) and commitStrategy as ElevenLabs UI's Speech Input
// passes it (elevenlabs/ui apps/www/registry/elevenlabs-ui/ui/speech-input.tsx, MIT: "vad" commits at each pause).
//
// What changes is how the microphone reaches Scribe, so silence isn't paid for (Scribe bills the audio streamed to it,
// speech or not: measured, 2 min of silence cost 35 credits; a connection sent nothing cost none, and ElevenLabs closed
// it after 15 s):
// - speech is found by Silero VAD, @ricky0123/vad-web's MicVAD (its microphone, its v6 model as the docs recommend,
//   its defaults for when speech starts and ends), and Scribe, in its manual-audio mode, is sent the 16 kHz frames
//   from speech start (with the frames before it MicVAD keeps, preSpeechPadMs) to speech end;
// - at speech end what was said is committed (Scribe's own VAD commits at its pause while the frames still flow;
//   this commits what it didn't);
// - a connection is opened at the first speech and again after ElevenLabs closes an idle one, the audio waiting
//   meanwhile, so nothing said while it connects is lost.
// The app serves MicVAD's model and worklet (vadAssetPath) and onnxruntime-web's WebAssembly (onnxWasmPath), copied
// from the packages as the vad-web docs' Vite setup copies them (docs.vad.ricky0123.com, Browser).
// It is running once the microphone is (what is said from then on is kept), and ends (onSpeechEnd) on an error.
import type { DictationAdapter } from "@assistant-ui/react";
import { AudioFormat, CommitStrategy, RealtimeEvents, Scribe } from "@elevenlabs/client";
import { getDefaultRealTimeVADOptions, MicVAD } from "@ricky0123/vad-web";

const SAMPLE_RATE = 16000; // MicVAD's frames' and Scribe's

// A frame as Scribe takes it: PCM16, as the client's scribeAudioProcessor converts it, base64.
const pcm16 = (frame: Float32Array) => {
  const samples = new Int16Array(frame.length);
  for (let i = 0; i < frame.length; i++) {
    const sample = Math.max(-1, Math.min(1, frame[i]));
    samples[i] = sample < 0 ? sample * 32768 : sample * 32767;
  }
  return base64(samples.buffer);
};
const base64 = (buffer: ArrayBuffer) => {
  const bytes = new Uint8Array(buffer);
  let text = "";
  for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
  return btoa(text);
};

/**
 * ElevenLabs Scribe v2 Realtime Adapter for Speech-to-Text
 *
 * Uses ElevenLabs Scribe v2 Realtime for real-time transcription via WebSocket.
 * Provides ultra-low latency (~150ms) transcription with support for 90+ languages.
 *
 * @see https://elevenlabs.io/docs/cookbooks/speech-to-text/streaming
 */
export class ElevenLabsScribeAdapter implements DictationAdapter {
  private tokenEndpoint: string;
  private languageCode: string | undefined;
  private commitStrategy: CommitStrategy | undefined;
  private filterBackgroundAudio: boolean | undefined;
  private vadSilenceThresholdSecs: number | undefined;
  private enableLogging: boolean | undefined;
  private vadAssetPath: string;
  private onnxWasmPath: string;
  private deviceId: () => string | undefined;
  private maxFailures: number;
  public disableInputDuringDictation: boolean;

  constructor(options: {
    tokenEndpoint: string;
    languageCode?: string;
    /**
     * Whether to disable text input while listening.
     * ElevenLabs Scribe returns cumulative transcripts that conflict
     * with simultaneous typing.
     * @default true
     */
    disableInputDuringDictation?: boolean;
    /** "vad": a transcript is committed at each pause in speech. */
    commitStrategy?: CommitStrategy;
    /** Scribe's background speech filtering, against nearby conversations and ambient noise. */
    filterBackgroundAudio?: boolean;
    /** With "vad", the pause in seconds that commits a transcript (Scribe's default 1.5). */
    vadSilenceThresholdSecs?: number;
    /** false: ElevenLabs keeps nothing of the session (zero retention). */
    enableLogging?: boolean;
    /** Where the app serves vad-web's dist/silero_vad_v6.onnx and dist/vad.worklet.bundle.min.js (its baseAssetPath). */
    vadAssetPath: string;
    /** Where the app serves onnxruntime-web's dist/ort-wasm-simd-threaded.{wasm,mjs} (vad-web's onnxWASMBasePath). */
    onnxWasmPath: string;
    /**
     * Connections in a row that fail with an error (one that isn't the account's) before the dictation ends with an
     * error, rather than reconnecting on each speech; a transcript resets the count. @default 3
     */
    maxFailures?: number;
    /** The microphone to open (a MediaDeviceInfo deviceId, as shadcn.io's Mic Selector gives it), read each time the
     *  microphone opens; unset or undefined, the browser's default. */
    deviceId?: () => string | undefined;
  }) {
    this.tokenEndpoint = options.tokenEndpoint;
    // Unset, Scribe identifies the language itself (the example's "en" made every other language English).
    this.languageCode = options.languageCode;
    this.commitStrategy = options.commitStrategy;
    this.filterBackgroundAudio = options.filterBackgroundAudio;
    this.vadSilenceThresholdSecs = options.vadSilenceThresholdSecs;
    this.enableLogging = options.enableLogging;
    this.vadAssetPath = options.vadAssetPath;
    this.onnxWasmPath = options.onnxWasmPath;
    this.deviceId = options.deviceId ?? (() => undefined);
    this.maxFailures = options.maxFailures ?? 3;
    this.disableInputDuringDictation =
      options.disableInputDuringDictation ?? true;
  }

  private audio(): MediaTrackConstraints {
    const deviceId = this.deviceId();
    return { channelCount: 1, echoCancellation: true, autoGainControl: true, noiseSuppression: true, ...(deviceId && { deviceId: { ideal: deviceId } }) }; // ideal: a microphone since unplugged falls back to another, rather than throwing OverconstrainedError
  }

  listen(): DictationAdapter.Session {
    const callbacks = {
      start: new Set<() => void>(),
      end: new Set<(result: DictationAdapter.Result) => void>(),
      speech: new Set<(result: DictationAdapter.Result) => void>(),
    };
    const setStatus = (status: DictationAdapter.Status) => {
      (session as { status: DictationAdapter.Status }).status = status;
    };

    let fullTranscript = "";
    let partial = false; // a partial transcript shown that no commit has ended yet
    let failures = 0; // connections in a row that failed with an error
    let paused = false; // no new speech is taken (PausableDictation)
    let connection: ReturnType<typeof Scribe.connect> | null = null;
    let opening = false; // a connection is being opened
    let ready = false; // the connection's session has started
    // What waits while a connection opens: audio, and null for a commit.
    const waiting: (string | null)[] = [];
    let releaseMic = () => {};
    const ended = () => session.status.type === "ended";

    const end = (reason: "stopped" | "cancelled" | "error") => {
      if (ended()) return;
      setStatus({ type: "ended", reason });
      releaseMic();
      connection?.close();
      connection = null;
      if (reason === "cancelled") return;
      for (const cb of callbacks.end) cb({ transcript: fullTranscript.trim() });
    };
    // A partial ended without words (an empty commit, or its connection gone) still ends, so the caller isn't left
    // showing it.
    const settle = () => {
      if (!partial) return;
      partial = false;
      for (const cb of callbacks.speech) cb({ transcript: "", isFinal: true });
    };
    // A connection is over, not the call: ElevenLabs closes one sent nothing for a while (measured: 15 s), one at
    // its time limit, or one that drops; the next speech opens another.
    const drop = (gone: ReturnType<typeof Scribe.connect>) => {
      if (connection !== gone) return;
      connection = null;
      ready = false;
      gone.close();
      settle();
    };
    // What ends the call: the account can't transcribe (ElevenLabs' auth, quota and terms errors).
    const FATAL = new Set(["auth_error", "quota_exceeded", "unaccepted_terms"]);

    // A connection for what is said: one at a time, opened when needed.
    const connect = async () => {
      const tokenResponse = await fetch(this.tokenEndpoint, { method: "POST" });
      if (!tokenResponse.ok) throw new Error(`Failed to get token: ${tokenResponse.statusText}`);
      const { token } = await tokenResponse.json();
      opening = false;
      if (ended()) return;
      const opened = Scribe.connect({
        token,
        modelId: "scribe_v2_realtime",
        ...(this.languageCode && { languageCode: this.languageCode }),
        audioFormat: AudioFormat.PCM_16000,
        sampleRate: SAMPLE_RATE,
        ...(this.commitStrategy && { commitStrategy: this.commitStrategy }),
        ...(this.filterBackgroundAudio && { filterBackgroundAudio: true }),
        ...(this.vadSilenceThresholdSecs && { vadSilenceThresholdSecs: this.vadSilenceThresholdSecs }),
        ...(this.enableLogging === false && { enableLogging: false }),
      });
      connection = opened;
      opened.on(RealtimeEvents.SESSION_STARTED, () => {
        if (connection !== opened) return;
        ready = true;
        for (const audio of waiting.splice(0)) send(audio);
      });
      opened.on(RealtimeEvents.PARTIAL_TRANSCRIPT, (data) => {
        if (connection !== opened || !data.text) return;
        partial = true;
        for (const cb of callbacks.speech) cb({ transcript: data.text, isFinal: false });
      });
      opened.on(RealtimeEvents.COMMITTED_TRANSCRIPT, (data) => {
        if (connection !== opened) return;
        if (!data.text?.trim()) return settle();
        partial = false;
        failures = 0;
        fullTranscript = `${fullTranscript}${data.text} `;
        for (const cb of callbacks.speech) cb({ transcript: data.text, isFinal: true });
      });
      opened.on(RealtimeEvents.CLOSE, () => drop(opened));
      // The client emits ERROR for every error message (AUTH_ERROR and the rest too) and for a socket that fails.
      opened.on(RealtimeEvents.ERROR, (error) => {
        if (connection !== opened) return;
        const type = (error as { message_type?: string } | undefined)?.message_type;
        if ((type && FATAL.has(type)) || ++failures >= this.maxFailures) {
          console.error("ElevenLabs Scribe error:", error);
          return end("error");
        }
        drop(opened);
      });
    };
    // Audio to Scribe, or (null) the end of what was said: Scribe, sent no more audio, would not see the pause its
    // VAD commits on, so it is committed. A socket already closing throws: that connection is over, and the audio
    // waits for the next.
    const send = (audio: string | null) => {
      if (connection && ready) {
        try {
          return audio === null ? connection.commit() : connection.send({ audioBase64: audio });
        } catch {
          drop(connection);
        }
      }
      if (audio === null && !waiting.length) return; // nothing to commit
      waiting.push(audio);
      ensure();
    };
    // A connection opened if there is none: on the first sign of speech, before any audio is sent, so it is ready by
    // the time speech is confirmed (an unused one costs nothing, and ElevenLabs closes it).
    const ensure = () => {
      if (connection || opening) return;
      opening = true;
      connect().catch((error) => {
        console.error("ElevenLabs Scribe connection failed:", error);
        end("error");
      });
    };

    // MicVAD on the microphone: Scribe is sent the frames of confirmed speech (onSpeechRealStart, once it has lasted
    // minSpeechMs) to its end, with those kept from before it; a misfire (a cough, a click) is sent nothing. Made
    // stopped (startOnLoad false), so a call ended while it loads never opens the microphone.
    const openMic = async () => {
      const padFrames = Math.ceil(
        (getDefaultRealTimeVADOptions("v6").preSpeechPadMs * SAMPLE_RATE) / 1000 / 512, // v6's frames are 512 samples
      );
      const before: string[] = []; // frames not sent: the latest while no one speaks, all of a start not yet confirmed
      let starting = false; // speech has started, not yet confirmed
      let speaking = false; // confirmed: frames go to Scribe
      let started = false; // start returned: destroy releases it
      let opened: MediaStream | undefined; // the microphone as start opened it
      const vad = await MicVAD.new({
        model: "v6",
        startOnLoad: false,
        baseAssetPath: this.vadAssetPath,
        onnxWASMBasePath: this.onnxWasmPath,
        // MicVAD's own constraints (real-time-vad.js getStream), on the chosen microphone when there is one.
        getStream: async () => (opened = await navigator.mediaDevices.getUserMedia({ audio: this.audio() })),
        resumeStream: () => navigator.mediaDevices.getUserMedia({ audio: this.audio() }),
        onFrameProcessed: (_, frame) => {
          if (ended()) return;
          const audio = pcm16(frame);
          if (speaking) return send(audio);
          before.push(audio);
          if (!starting && before.length > padFrames) before.shift();
        },
        onSpeechStart: () => {
          if (paused) return;
          starting = true;
          ensure();
        },
        onSpeechRealStart: () => {
          if (!starting) return; // began while paused
          starting = false;
          speaking = true;
          for (const audio of before.splice(0)) send(audio);
        },
        onSpeechEnd: () => {
          if (!speaking) return; // its start wasn't taken (paused): nothing was sent
          speaking = false;
          send(null);
        },
        onVADMisfire: () => {
          starting = false;
          before.splice(0, Math.max(0, before.length - padFrames));
        },
      });
      // vad-web's destroy throws on a MicVAD whose start has not returned, before it releases anything: a microphone
      // its start opened before failing is stopped here. Its model it keeps private, so that stays held.
      releaseMic = () => {
        if (started) void vad.destroy();
        else opened?.getTracks().forEach((track) => track.stop());
      };
      if (ended()) return releaseMic();
      try {
        await vad.start();
        started = true;
      } catch (error) {
        releaseMic();
        throw error;
      }
      if (ended()) return releaseMic();
      setStatus({ type: "running" });
      for (const cb of callbacks.start) cb();
    };

    const session: DictationAdapter.Session & { pause(paused: boolean): void } = {
      status: { type: "starting" },
      // PausableDictation (@harness-ui/voice): no new speech is taken while paused; speech under way goes on to its end.
      pause: (on: boolean) => {
        paused = on;
      },
      stop: async () => {
        if (connection && ready) {
          send(null); // a commit, as at the end of speech: a socket already closing doesn't keep it from ending
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        end("stopped");
      },
      cancel: () => end("cancelled"),
      onSpeechStart: (callback: () => void) => {
        callbacks.start.add(callback);
        return () => {
          callbacks.start.delete(callback);
        };
      },
      onSpeechEnd: (callback: (result: DictationAdapter.Result) => void) => {
        callbacks.end.add(callback);
        return () => {
          callbacks.end.delete(callback);
        };
      },
      onSpeech: (callback: (result: DictationAdapter.Result) => void) => {
        callbacks.speech.add(callback);
        return () => {
          callbacks.speech.delete(callback);
        };
      },
    };

    openMic().catch((error) => {
      console.error("ElevenLabs Scribe microphone failed:", error);
      end("error");
    });
    return session;
  }
}
export { CommitStrategy }
