import { createRequire } from "node:module"
import { resolve } from "node:path"
import { gzipSync } from "node:zlib"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import { compression } from "vite-plugin-compression2"
import { viteStaticCopy } from "vite-plugin-static-copy"

// https://vite.dev/config/
const agent = new URL(process.env.AGENT_URL ?? "http://localhost:8100")

// The build is embedded in the binaries (web.go) and served gzipped (statigz): the bundle's assets get a .gz beside
// them (vite-plugin-compression2; index.html left as it is), and the voice call's assets are copied only gzipped
// (17 MB raw; `vite preview` doesn't serve them, the dev server does).
//
// The voice call's assets, served beside the page at /voice/assets/:
// vad-web's model and worklet and onnxruntime-web's WebAssembly, as the vad-web docs' Vite setup copies them
// (docs.vad.ricky0123.com, Browser), and @elevenlabs/client's player worklet. Resolved from voice-elevenlabs, whose
// dependencies they are.
const fromVoice = createRequire(resolve(import.meta.dirname, "../../packages/voice-elevenlabs/package.json"))
const fromVad = createRequire(fromVoice.resolve("@ricky0123/vad-web/package.json"))
const voiceAssets = [
  fromVad.resolve("@ricky0123/vad-web/dist/silero_vad_v6.onnx"),
  fromVad.resolve("@ricky0123/vad-web/dist/vad.worklet.bundle.min.js"),
  fromVad.resolve("onnxruntime-web/ort-wasm-simd-threaded.wasm"),
  fromVad.resolve("onnxruntime-web/ort-wasm-simd-threaded.mjs"),
  fromVoice.resolve("@elevenlabs/client/worklets/audioConcatProcessor.js"),
]

export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    tailwindcss(),
    // Gzipped for the build; the dev server serves them as they are.
    viteStaticCopy({
      targets: voiceAssets.map((src) =>
        command === "build"
          ? {
              src,
              dest: "voice/assets",
              rename: (name: string, ext: string) => ({ stripBase: true as const, name: `${name}.${ext}.gz` }),
              transform: { encoding: "buffer" as const, handler: (content: Buffer) => gzipSync(content, { level: 9 }) },
            }
          : { src, dest: "voice/assets", rename: { stripBase: true as const } },
      ),
    }),
    // The originals stay beside the .gz, so `vite preview` (which the recordings use: README, "Tests") serves them;
    // statigz sends the .gz to a browser that takes gzip.
    compression({ algorithms: ["gzip"], exclude: /\.html$/, threshold: 1024 }),
  ],
  // The agent, same-origin under /agent, as harness-ui serves it (harness-ui -- <agent command>).
  server: {
    proxy: {
      "/agent": { target: agent.origin },
      // The voice call's routes (examples/host): POST /voice/scribe-token and /voice/speech, GET /voice/token.
      "^/voice/(scribe-token|speech|token)$": { target: agent.origin },
    },
  },
  // Served, the page isn't the agent's server, so MCP app views load from the agent's sandbox.
  define:
    command === "serve" && !process.env.VITE_SANDBOX_URL
      ? { "import.meta.env.VITE_SANDBOX_URL": JSON.stringify(`${agent.protocol}//sandbox.${agent.host}/sandbox.html`) }
      : {},
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "./src"),
    },
  },
}))
