// threadKey (src/index.ts) says which thread is open as the page sees it: a voice call is the thread's it was started
// on, and ends when another thread is opened. A new thread saved by its first message keeps its key; a save that ends
// after another thread was opened is a switch. The real client
// (useAgentRuntime, react-ag-ui) in jsdom against a fake server.
// usage: node --test test/*.test.mjs
import { registerHooks } from "node:module"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import assert from "node:assert/strict"
import { JSDOM } from "jsdom"

registerHooks({
  resolve(spec, ctx, next) {
    try {
      return next(spec, ctx)
    } catch (e) {
      if (spec.startsWith(".")) return next(`${spec}.ts`, ctx)
      throw e
    }
  },
})
const dom = new JSDOM("<!doctype html><div id=root></div>", { url: "http://localhost/" })
for (const k of ["window", "document", "HTMLElement", "Node", "MutationObserver", "getComputedStyle"]) globalThis[k] ??= dom.window[k]
globalThis.requestAnimationFrame ??= (f) => setTimeout(() => f(Date.now()), 0)
globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id)

const { createElement } = await import("react")
const { createRoot } = await import("react-dom/client")
const { AssistantRuntimeProvider } = await import("@assistant-ui/react")
const { useAgentRuntime } = await import(join(dirname(fileURLToPath(import.meta.url)), "../src/index.ts"))
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } })
const sse = (events) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })

// A server with a saved thread t2; a new thread's save answers "t1" when created.answer() is called.
function server({ slowRead = 0 } = {}) {
  let answer = () => {}
  const created = new Promise((ok) => (answer = ok))
  const fetch = async (input, init = {}) => {
    const path = new URL(typeof input === "string" ? input : input.url).pathname
    const method = (init.method ?? "GET").toUpperCase()
    if (path === "/threads" && method === "GET") return json([{ id: "t2", title: "Saved", running: false }])
    if (path === "/threads" && method === "POST") return created.then(() => json({ id: "t1" }))
    if (/^\/threads\/t[12]\/runs$/.test(path)) {
      const threadId = path.split("/")[2]
      return sse([{ type: "RUN_STARTED", threadId, runId: "r1" }, { type: "RUN_FINISHED", threadId, runId: "r1", outcome: { type: "success" } }])
    }
    if (/^\/threads\/t[12]\/state$/.test(path)) return new Response("", { headers: { "content-type": "text/event-stream" } })
    if (/^\/threads\/t[12]$/.test(path)) return tick(slowRead).then(() => json({ id: path.split("/")[2], messages: [], running: false, runId: null }))
    return json({}, 404)
  }
  return { fetch, answer: () => answer() }
}

async function mount(fetch) {
  const host = {}
  function App() {
    const agent = useAgentRuntime({ url: "http://key.test", fetch })
    Object.assign(host, { runtime: agent.runtime, threadId: agent.threadId, key: agent.threadKey })
    return createElement(AssistantRuntimeProvider, { runtime: agent.runtime })
  }
  const root = createRoot(dom.window.document.createElement("div"))
  root.render(createElement(App))
  await tick(200)
  return { host, root }
}

test("a new thread saved by its first message keeps its key", { timeout: 20000 }, async (t) => {
  t.mock.method(console, "warn", () => {})
  const srv = server()
  const { host, root } = await mount(srv.fetch)
  const before = host.key
  host.runtime.thread.composer.setText("Hello")
  const sent = host.runtime.thread.composer.send()
  await tick(50)
  srv.answer()
  await sent
  for (let i = 0; i < 100 && host.threadId !== "t1"; i++) await tick(10)
  assert.deepEqual([host.threadId, host.key], ["t1", before])
  root.unmount()
})

test("a save that ends after another thread was opened is a switch", { timeout: 20000 }, async (t) => {
  t.mock.method(console, "warn", () => {})
  const srv = server()
  const { host, root } = await mount(srv.fetch)
  host.runtime.thread.composer.setText("Hello")
  void host.runtime.thread.composer.send()
  await tick(50)
  await host.runtime.threads.switchToThread("t2") // while the new thread is being saved
  await tick(100)
  const onSaved = host.key
  srv.answer()
  for (let i = 0; i < 100 && host.key === onSaved; i++) await tick(10)
  assert.notEqual(host.key, onSaved, "opening the saved thread from t2 is another thread")
  root.unmount()
})

test("a new thread opened from a new thread is another thread", { timeout: 20000 }, async (t) => {
  t.mock.method(console, "warn", () => {})
  const { host, root } = await mount(server().fetch)
  const before = host.key
  await host.runtime.threads.switchToNewThread()
  await tick(100)
  assert.deepEqual([host.threadId, host.key !== before], ["", true])
  root.unmount()
})
