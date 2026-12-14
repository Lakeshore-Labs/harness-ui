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
    // Thread t1 is there, with nothing in it yet; a new thread's first message creates t9, whose run answers at once.
    if (path === "/threads/t1") return json({ messages: [], running: false })
    if (route.request().method() === "POST" && path === "/threads") return json({ id: "t9" })
    if (path === "/threads/t1/runs") {
      const events = [{ type: "RUN_STARTED", threadId: "t1", runId: "r0" }, { type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" }, { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "Hello." }, { type: "TEXT_MESSAGE_END", messageId: "m1" }, { type: "RUN_FINISHED", threadId: "t1", runId: "r0", outcome: { type: "success" } }]
      return route.fulfill({ contentType: "text/event-stream", body: events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") })
    }
    if (path === "/threads/t9/runs") {
      const events = [{ type: "RUN_STARTED", threadId: "t9", runId: "r1" }, { type: "RUN_FINISHED", threadId: "t9", runId: "r1", outcome: { type: "success" } }]
      return route.fulfill({ contentType: "text/event-stream", body: events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") })
    }
    return path === "/threads" ? json([{ id: "t1", title: "One", running: false }]) : json({}, path === "/options" || path === "/capabilities" ? 501 : 404)
  })
  await page.goto("about:blank")
  await page.goto(`${origin}/check.html`)
  const got = await page.evaluate(async ({ ui, voice }) => {
    Object.assign(window, { $RefreshReg$: () => {}, $RefreshSig$: () => (type) => type, __vite_plugin_react_preamble_installed__: true })
    const cjs = (m) => m.default ?? m
    const React = cjs(await import("/@id/react"))
    const { createRoot } = cjs(await import("/@id/react-dom/client"))
    const { flushSync } = cjs(await import("/@id/react-dom"))
    const { AgentProvider, useAgent } = await import(`/@fs${ui}/index.ts`)
    const { VoiceCall, registerVoiceSession, voiceStore, voiceHooks, stopRealtimeSession } = await import(`/@fs${voice}/index.ts`)
    // A provider's session, the page's, which takes a call for either thread; it connects at once.
    let ends = 0
    registerVoiceSession({
      startSession: async (_config, call) => (call.status("connected"), "c"),
      endSession: async () => void ends++,
      sendTextMessage() {}, sendContextualUpdate() {}, setMicMuted() {}, setAudioMuted() {},
    })
    const h = React.createElement
    // Each chat's agent, to switch its thread; the first is opened on thread t1.
    const agents = {}
    const Grab = ({ name }) => ((agents[name] = useAgent()), null)
    // The first chat draws its call twice, as a chat window and an orb on one thread do; the second view can be closed.
    let second = null
    const Second = () => {
      const [on, setOn] = React.useState(true)
      second = setOn
      return on ? h("span", { id: "a2" }, h(VoiceCall, { credentials: async () => ({}) })) : null
    }
    // The first chat's view is drawn afresh for each thread (a host's key={threadKey}): a call must not carry over.
    const Keyed = () => h(VoiceCall, { key: useAgent().threadKey, credentials: async () => ({}) })
    const chat = (name) =>
      h("div", { id: name }, h(AgentProvider, { url: `/agent${name}`, threadId: name === "a" ? "t1" : undefined }, h(Grab, { name }), name === "a" ? h(Keyed) : h(VoiceCall, { credentials: async () => ({}) }), name === "a" && h(Second)))
    flushSync(() => createRoot(document.getElementById("root")).render(h(React.Fragment, null, chat("a"), chat("b"))))
    const wait = () => new Promise((r) => setTimeout(r, 100))
    // Which of the two shows the call's controls (in a call), and which its start button.
    const shown = () => ["a", "b"].map((n) => (document.querySelector(`#${n} [data-slot=voice-call]`) ? "call" : "start"))
    const before = shown()
    // A call on the first chat; a run of its thread ends: the call hears of it once. The second view of it closes: the
    // call goes on.
    const cues = []
    const onRunEnded = voiceHooks.onRunEnded
    voiceHooks.onRunEnded = (text) => cues.push(text)
    document.querySelector("#a button").click()
    await wait()
    agents.a.runtime.thread.append({ role: "user", content: [{ type: "text", text: "Hi." }] })
    for (let i = 0; i < 30 && agents.a.runtime.thread.getState().isRunning !== false; i++) await wait()
    await wait()
    voiceHooks.onRunEnded = onRunEnded
    flushSync(() => second(false))
    await wait()
    await wait()
    const twoViews = { cues: cues.length, status: voiceStore.getState().realtimeStatus }
    await stopRealtimeSession()
    await wait()
    const endsBefore = ends
    document.querySelector("#a button").click()
    await wait()
    const inA = shown()
    document.querySelector("#b button").click()
    await wait()
    const inB = shown()
    const endsAtB = ends - endsBefore
    // Back to the first chat's call, then another thread opened in it: the call was t1's, so it ends.
    document.querySelector("#a button").click()
    await wait()
    const again = shown()
    await agents.a.runtime.threads.switchToNewThread()
    await wait()
    const switched = shown()
    const callAfterSwitch = voiceStore.getState().realtimeStatus
    // The second chat is on a new thread, not yet saved: a call there, then a saved thread opened in it, ends too.
    document.querySelector("#b button").click()
    await wait()
    const onNew = shown()
    await agents.b.runtime.threads.switchToThread("t1")
    await wait()
    const fromNew = shown()
    const last = voiceStore.getState().realtimeStatus
    // A new thread again, a call on it, and its first message, which saves it (POST /threads): the same thread, so the
    // call goes on.
    await agents.b.runtime.threads.switchToNewThread()
    await wait()
    document.querySelector("#b button").click()
    await wait()
    agents.b.runtime.thread.append({ role: "user", content: [{ type: "text", text: "Hello." }] })
    for (let i = 0; i < 30 && agents.b.threadId !== "t9"; i++) await wait()
    await wait()
    return { twoViews, before, inA, inB, ends: endsAtB, again, switched, call: callAfterSwitch, onNew, fromNew, last, saved: agents.b.threadId, afterSave: shown(), callAfterSave: voiceStore.getState().realtimeStatus }
  }, { ui: resolve(ui, "src"), voice: resolve(ui, "../voice/src") })
  check("a call drawn twice hears of a run's end once, and goes on when one of the two closes", got.twoViews.cues === 1 && got.twoViews.status === "connected", got)
  check("two chats, no call: both offer one", got.before.join() === "start,start", got)
  check("a call started in the first chat is that chat's: the other still offers one", got.inA.join() === "call,start", got)
  check("a call started in the second ends the first's: one call on the page", got.inB.join() === "start,call" && got.ends === 1, got)
  check("another thread opened in a chat ends that chat's call, which was the first thread's", got.again.join() === "call,start" && got.switched.join() === "start,start" && got.call === "disconnected", got)
  check("a saved thread opened in a chat whose call began on a new thread ends that call too", got.onNew.join() === "start,call" && got.fromNew.join() === "start,start" && got.last === "disconnected", got)
  check("a new thread saved by its first message is the same thread: its call goes on", got.saved === "t9" && got.afterSave.join() === "start,call" && got.callAfterSave === "connected", got)
} finally {
  await browser.close()
  vite.kill()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
