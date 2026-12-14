// The page's one voice call is the thread's it was started for, in a real browser: Vite (from apps/web) serves the
// modules, and a blank page draws two chats (two AgentProviders, each with a VoiceCall) over one stand-in voice session
// (registerVoiceSession). A call started in one chat shows only there; started in the other, the first's ends. No keys,
// no audio.
// Usage: node packages/ui/scripts/voice-threads-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5296
const origin = `http://localhost:${PORT}`

const vite = spawn("./node_modules/.bin/vite", ["--port", String(PORT), "--strictPort"], { cwd: resolve(ui, "../../apps/web"), stdio: ["ignore", "pipe", "pipe"] })
process.on("exit", () => vite.kill())
await new Promise((ok, fail) => {
  vite.stdout.on("data", (d) => String(d).includes("ready in") && ok())
  vite.on("exit", (code) => fail(new Error(`vite exited (${code})`)))
})
const browser = await chromium.launch({ channel: "chrome" })
let failed = 0
const check = (name, ok, got) => {
  if (!ok) failed++
  console.log(`${ok ? "PASS" : "FAIL"} ${name}\n     got ${JSON.stringify(got)}`)
}
try {
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.route(`${origin}/check.html`, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>check</title><body><div id=root></div></body>" }))
  await page.route(/\/agent[ab]\//, (route) => {
    const path = new URL(route.request().url()).pathname.slice("/agenta".length)
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
    return path === "/threads" ? json([]) : json({}, path === "/options" || path === "/capabilities" ? 501 : 404)
  })
  await page.goto("about:blank")
  await page.goto(`${origin}/check.html`)
  const got = await page.evaluate(async ({ ui, voice }) => {
    Object.assign(window, { $RefreshReg$: () => {}, $RefreshSig$: () => (type) => type, __vite_plugin_react_preamble_installed__: true })
    const cjs = (m) => m.default ?? m
    const React = cjs(await import("/@id/react"))
    const { createRoot } = cjs(await import("/@id/react-dom/client"))
    const { flushSync } = cjs(await import("/@id/react-dom"))
    const { AgentProvider } = await import(`/@fs${ui}/index.ts`)
    const { VoiceCall, registerVoiceSession, voiceStore } = await import(`/@fs${voice}/index.ts`)
    // A provider's session, the page's, which takes a call for either thread; it connects at once.
    let ends = 0
    registerVoiceSession({
      startSession: async () => (voiceStore.getState().setRealtimeStatus("connected"), "c"),
      endSession: async () => (ends++, voiceStore.getState().setRealtimeStatus("disconnected")),
      sendTextMessage() {}, sendContextualUpdate() {}, setMicMuted() {}, setAudioMuted() {},
    })
    const h = React.createElement
    const chat = (name) => h("div", { id: name }, h(AgentProvider, { url: `/agent${name}` }, h(VoiceCall, { credentials: async () => ({}) })))
    flushSync(() => createRoot(document.getElementById("root")).render(h(React.Fragment, null, chat("a"), chat("b"))))
    const wait = () => new Promise((r) => setTimeout(r, 100))
    // Which of the two shows the call's controls (in a call), and which its start button.
    const shown = () => ["a", "b"].map((n) => (document.querySelector(`#${n} [data-slot=voice-call]`) ? "call" : "start"))
    const before = shown()
    document.querySelector("#a button").click()
    await wait()
    const inA = shown()
    document.querySelector("#b button").click()
    await wait()
    return { before, inA, inB: shown(), ends }
  }, { ui: resolve(ui, "src"), voice: resolve(ui, "../voice/src") })
  check("two chats, no call: both offer one", got.before.join() === "start,start", got)
  check("a call started in the first chat is that chat's: the other still offers one", got.inA.join() === "call,start", got)
  check("a call started in the second ends the first's: one call on the page", got.inB.join() === "start,call" && got.ends === 1, got)
} finally {
  await browser.close()
  vite.kill()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
