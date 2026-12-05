// A reply whose stream broke off is read again from the server (src/index.ts, as assistant-ui's useDurableTakeover);
// when that read fails too (the server is unreachable), it is tried again after 5 s, not at once. The real client
// (useAgentRuntime, react-ag-ui) in jsdom against a fake server whose run stream ends early and whose thread read fails.
// Without the wait the client reads again in the same microtask run, without end: this test then doesn't fail, it hangs
// until node runs out of memory.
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

test("a failed re-read of a reply that broke off waits before it is tried again", { timeout: 20000 }, async (t) => {
  t.mock.method(console, "warn", () => {})
  t.mock.method(console, "error", () => {})
  let reads = 0 // the thread's reads after the run broke off
  let broke = false
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } })
  const fetch = async (input, init = {}) => {
    const path = new URL(typeof input === "string" ? input : input.url).pathname
    const method = (init.method ?? "GET").toUpperCase()
    if (path === "/threads" && method === "GET") return json([])
    if (path === "/threads" && method === "POST") return json({ id: "t1" })
    if (path === "/threads/t1/runs") {
      const events = [
        { type: "RUN_STARTED", threadId: "t1", runId: "r1" },
        { type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" },
        { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "The answer starts" },
      ]
      const enc = new TextEncoder()
      return new Response(
        new ReadableStream({
          async start(c) {
            for (const e of events) {
              c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`))
              await tick(1)
            }
            broke = true
            c.close() // no RUN_FINISHED: the connection ended
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    }
    if (path === "/threads/t1/state") return new Response("", { headers: { "content-type": "text/event-stream" } })
    if (path === "/threads/t1") {
      if (!broke) return json({ id: "t1", messages: [], running: false, runId: null })
      reads++
      await tick(1)
      throw new TypeError("fetch failed") // the server is unreachable
    }
    return json({}, 404)
  }
  const host = {}
  function App() {
    const agent = useAgentRuntime({ url: "http://takeover.test", fetch })
    host.runtime = agent.runtime
    return createElement(AssistantRuntimeProvider, { runtime: agent.runtime })
  }
  const root = createRoot(dom.window.document.createElement("div"))
  root.render(createElement(App))
  await tick(200)
  host.runtime.thread.composer.setText("Hello")
  await host.runtime.thread.composer.send()
  for (let i = 0; i < 200 && reads === 0; i++) await tick(10)
  assert.equal(reads, 1, "the thread is read again once the reply broke off")
  await tick(500)
  root.unmount()
  assert.equal(reads, 1, "and not again at once when that read fails")
})

test("a queued follow-up gives the frontend result time to reach the server", async () => {
  const { DurableHttpAgent } = await import("../src/durable-agent.ts")
  const { firstValueFrom } = await import("rxjs")
  const agent = new DurableHttpAgent({ baseUrl: "http://takeover.test", threadId: "t1" })
  agent.hasQueuedMessage = () => true
  let aborted
  agent.setFetch(async (input) => {
    if (!String(input).endsWith("/runs")) return Response.json({ id: "t1", running: false, messages: [] })
    aborted = agent.abortController.signal.aborted
    const body = 'data: {"type":"RUN_STARTED","threadId":"t1","runId":"r1"}\n\n'
    return new Response(body, { headers: { "content-type": "text/event-stream" } })
  })
  const event = await firstValueFrom(agent.run({
    threadId: "t1", runId: "r1", state: { waitingForAppTools: { click: "browser_click" } },
    messages: [{ id: "result", role: "tool", toolCallId: "click", content: "Page Snapshot" }],
    tools: [], context: [], forwardedProps: {},
  }), { defaultValue: null })
  assert.equal(aborted, false, "the upload was cancelled before it began")
  assert.equal(event?.type, "RUN_STARTED")
})
