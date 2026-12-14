// A voice call ends when VoiceCall unmounts mid-call, in a real browser: Vite (from apps/web) serves the modules, and a
// blank page mounts VoiceCall inside AgentProvider with a stand-in voice session (registerVoiceSession) that counts
// endSession and connects at once, starts a call from VoiceCall's button, then unmounts VoiceCall. No keys, no audio.
// Usage: node packages/ui/scripts/voice-unmount-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5297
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
  await page.route(`${origin}/agent/**`, (route) => {
    const path = new URL(route.request().url()).pathname.slice("/agent".length)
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
    const { VoiceCall, registerVoiceSession } = await import(`/@fs${voice}/index.ts`)
    let ends = 0
    registerVoiceSession({ startSession: async (_config, call) => (call.status("connected"), "c"), endSession: async () => void ends++, sendTextMessage() {}, sendContextualUpdate() {}, setMicMuted() {}, setAudioMuted() {} })
    const h = React.createElement
    const root = createRoot(document.getElementById("root"))
    const tree = (on) => h(AgentProvider, { url: "/agent" }, on ? h(VoiceCall, { credentials: async () => ({}) }) : null)
    flushSync(() => root.render(tree(true)))
    // Idle at mount and unmount: nothing to end.
    flushSync(() => root.render(tree(false)))
    const idle = ends
    flushSync(() => root.render(tree(true)))
    // A call started as a person starts one, so it is this thread's: its start button.
    document.querySelector("#root button").click()
    await new Promise((r) => setTimeout(r, 50))
    await new Promise((r) => setTimeout(r, 200))
    flushSync(() => root.render(tree(false)))
    await new Promise((r) => setTimeout(r, 200))
    return { idle, connected: ends - idle }
  }, { ui: resolve(ui, "src"), voice: resolve(ui, "../voice/src") })
  check("unmounting VoiceCall with no call on ends nothing", got.idle === 0, got)
  check("unmounting VoiceCall mid-call ends the call", got.connected === 1, got)
} finally {
  await browser.close()
  vite.kill()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
