// A page that opens a thread whose turn waits on a frontend tool call gets the history with the call unanswered and no
// run to rejoin (the bridge's Thread). The real client (useAgentRuntime, react-ag-ui) in jsdom against a fake server
// that answers so: it does not run the call, and the user's next message answers it as cancelled, which continues the
// thread.
// usage: node --test test/restored-unanswered.test.mjs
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
const { AssistantRuntimeProvider, useAssistantTool } = await import("@assistant-ui/react")
const { useAgentRuntime } = await import(join(dirname(fileURLToPath(import.meta.url)), "../src/index.ts"))
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

for (const how of ["opened by its address", "chosen from the thread list"])
test(`a thread ${how} does not run an unanswered frontend call, and the next message answers it`, { timeout: 30000 }, async (t) => {
  t.mock.method(console, "warn", () => {})
  const requests = []
  const runs = []
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } })
  const sse = (events) => {
    const enc = new TextEncoder()
    return new Response(
      new ReadableStream({
        async start(c) {
          for (const e of events) {
            c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`))
            await tick(1)
          }
          c.close()
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    )
  }
  // Run r1, which ended with the page's call pending: served only if the client asks to rejoin, which it must not.
  const r1 = [
    { type: "RUN_STARTED", threadId: "t1", runId: "r1" },
    { type: "TOOL_CALL_START", toolCallId: "tc-1", toolCallName: "click", parentMessageId: "tc-1-message" },
    { type: "TOOL_CALL_ARGS", toolCallId: "tc-1", delta: '{"target":"e1"}' },
    { type: "TOOL_CALL_END", toolCallId: "tc-1" },
    { type: "RUN_FINISHED", threadId: "t1", runId: "r1", outcome: { type: "success", pendingToolCallIds: ["tc-1"] } },
  ]
  const fetch = async (input, init = {}) => {
    const path = new URL(typeof input === "string" ? input : input.url).pathname
    const method = (init.method ?? "GET").toUpperCase()
    requests.push(`${method} ${path}`)
    if (path === "/threads" && method === "GET") return json([{ id: "t1", title: "Click" }])
    if (path === "/threads/t1")
      return json({
        id: "t1",
        running: false,
        runId: null,
        messages: [
          { id: "u1", role: "user", content: "click it" },
          { id: "tc-1-message", role: "assistant", toolCalls: [{ id: "tc-1", type: "function", function: { name: "click", arguments: '{"target":"e1"}' } }] },
        ],
      })
    if (path === "/threads/t1/stream") return sse(r1)
    if (path === "/threads/t1/state") return new Response("", { headers: { "content-type": "text/event-stream" } })
    if (path === "/threads/t1/runs") {
      const body = JSON.parse(init.body)
      runs.push(body)
      return sse([
        { type: "RUN_STARTED", threadId: "t1", runId: body.runId },
        { type: "RUN_FINISHED", threadId: "t1", runId: body.runId, outcome: { type: "success" } },
      ])
    }
    return json({}, 404)
  }

  let executed = 0
  function ClickTool() {
    useAssistantTool({
      toolName: "click",
      description: "click an element",
      parameters: { type: "object", properties: { target: { type: "string" } } },
      execute: async () => {
        executed++
        return "Page Snapshot"
      },
    })
    return null
  }
  const host = {}
  function App() {
    const agent = useAgentRuntime({ url: "http://reload.test", fetch, ...(how === "opened by its address" && { threadId: "t1" }) })
    host.runtime = agent.runtime
    return createElement(AssistantRuntimeProvider, { runtime: agent.runtime }, createElement(ClickTool))
  }
  const root = createRoot(dom.window.document.createElement("div"))
  root.render(createElement(App))
  await tick(1000)
  if (how === "chosen from the thread list") {
    await host.runtime.threads.switchToThread("t1")
    await tick(1000)
  }
  const before = executed
  host.runtime.thread.composer.setText("try again")
  await host.runtime.thread.composer.send()
  await tick(1000)
  const parts = host.runtime.thread.getState().messages.flatMap((m) => m.content).filter((p) => p.type === "tool-call")
  root.unmount()

  const answer = runs.flatMap((r) => r.messages).find((m) => m.role === "tool" && m.toolCallId === "tc-1")
  assert.equal(parts.length, 1, "the restored page shows the call")
  const sent = runs[0]?.messages.map((m) => m.role + (m.role === "tool" ? ":" + JSON.stringify(m.content) : "")).join(" | ")
  assert.equal(before, 0, "the restored page ran the unanswered call before any message")
  assert.equal(sent, 'user | assistant | tool:"{\\"error\\":\\"Tool call cancelled by user\\"}" | user', "what the message's run carried")
  assert.ok(!requests.includes("GET /threads/t1/stream"), "the restored page rejoined a run")
  assert.equal(executed, 0, "the restored page ran the unanswered call")
  assert.match(String(answer?.error ?? answer?.content), /cancelled/, "the message's run answers the unanswered call as cancelled")
})
