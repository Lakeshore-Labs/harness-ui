// Replays AG-UI streams written from AG-UI's own examples (test/spec/<name>.jsonl, the page's
// requests beside them in <name>/agui.jsonl) through the real client: this package's
// useAgentRuntime (react-ag-ui), rendered by React in jsdom. A fake server sends each stream as it
// is, and a thread's read gets <name>.messages.json. These streams are not our bridge's: they tell
// react-ag-ui's own behaviour from the bridge's. Our bridge's traffic runs live, with this same
// client, in agent/replay_test.go (TestClientReplay, test/client-check.mjs).
// Checks: stable ids (a part, once shown, stays in a message with the same id), and live equals
// reloaded. KNOWN (known.mjs) lists what react-ag-ui gets wrong, with the evidence.
// usage: node --test test/*.test.mjs (SCENARIO=<name> for one)
import { registerHooks } from "node:module"
import { readFileSync, readdirSync } from "node:fs"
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
const here = dirname(fileURLToPath(import.meta.url))
const { useAgentRuntime } = await import(join(here, "../src/index.ts"))
const { KNOWN, shape, stableIds, sameThread } = await import(join(here, "known.mjs"))

const spec = join(here, "spec")
const lines = (path) => readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

// The stream's runs: RUN_STARTED up to RUN_FINISHED or RUN_ERROR.
function runsOf(events) {
  const runs = []
  for (const e of events) {
    if (e.type === "RUN_STARTED") runs.push([])
    runs.at(-1).push(e)
  }
  return runs
}

// A fake server for one thread: the stream's runs, each sent as it is to the run the client
// starts. It keeps the thread as a server does: each run's new user message as the client sent it,
// then the run's own messages (those of `history` its events name).
function server({ threadId, runs, history, failures }) {
  const queue = [...runs]
  let served = 0
  const thread = []
  const own = (run) => {
    const ids = new Set(run.flatMap((e) => [e.messageId, e.parentMessageId, e.toolCallId]).filter(Boolean))
    return history.filter((m) => ids.has(m.id) || ids.has(m.toolCallId))
  }
  const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } })
  async function fetch(input, init = {}) {
    const path = new URL(typeof input === "string" ? input : input.url).pathname
    const method = (init.method ?? "GET").toUpperCase()
    if (path === "/capabilities" || path === "/options") return json({}, 404)
    if (path === "/threads" && method === "GET") return json([])
    if (path === "/threads" && method === "POST") return json({ id: threadId })
    if (/^\/threads\/[^/]+$/.test(path)) return json({ id: threadId, messages: thread, running: false, runId: null })
    if (/^\/threads\/[^/]+\/runs$/.test(path)) {
      const run = queue.shift()
      const sent = JSON.parse(init.body).messages?.at(-1)
      if (sent?.role === "user" && !thread.some((m) => m.id === sent.id)) thread.push(sent)
      if (!run) {
        failures.push("the client started a run the stream doesn't have")
        return json({ error: "no run" }, 409)
      }
      const enc = new TextEncoder()
      return new Response(
        new ReadableStream({
          async start(c) {
            for (const e of run) {
              c.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`))
              await tick(1)
            }
            thread.push(...own(run).filter((m) => !thread.some((t) => t.id === m.id))) // an update stays where it first was
            served++
            c.close()
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    }
    if (/^\/threads\/[^/]+\/state$/.test(path)) return new Response("", { headers: { "content-type": "text/event-stream" } })
    failures.push(`unexpected request ${method} ${path}`)
    return json({}, 404)
  }
  return { fetch, served: () => served }
}

async function mount({ threadId, srv }) {
  const host = {}
  const snapshots = []
  function App() {
    const agent = useAgentRuntime({ url: "http://spec.test", threadId, fetch: srv.fetch })
    host.runtime = agent.runtime
    return createElement(AssistantRuntimeProvider, { runtime: agent.runtime })
  }
  const r = createRoot(dom.window.document.createElement("div"))
  r.render(createElement(App))
  await tick(20)
  const record = () => snapshots.push(shape(host.runtime.thread.getState().messages))
  const unsubscribe = host.runtime.thread.subscribe(record)
  record()
  return {
    host,
    snapshots,
    async settle() {
      for (let quiet = 0; quiet < 5; ) {
        const n = snapshots.length
        await tick(20)
        quiet = snapshots.length === n && !host.runtime.thread.getState().isRunning ? quiet + 1 : 0
      }
    },
    unmount() {
      unsubscribe()
      r.unmount()
    },
  }
}

const scenarios = readdirSync(spec)
  .filter((f) => f.endsWith(".jsonl"))
  .map((f) => f.slice(0, -".jsonl".length))
  .filter((name) => !process.env.SCENARIO || name === process.env.SCENARIO)

for (const name of scenarios) {
  test(name, { timeout: 60000 }, async () => {
    const failures = []
    const events = lines(join(spec, `${name}.jsonl`))
    const runs = runsOf(events)
    const history = JSON.parse(readFileSync(join(spec, `${name}.messages.json`), "utf8"))
    const threadId = events[0].threadId
    // How the page started each run: its user message, or its interrupt responses.
    const inputs = lines(join(spec, name, "agui.jsonl"))
      .filter((r) => r.dir === "req" && r.body && /\/runs$|^\/agent$/.test(r.path))
      .map((r) => JSON.parse(r.body))
    const served = new Set([...events.flatMap((e) => [e.messageId, e.parentMessageId]), ...history.map((m) => m.id)])
    const label = (id) => (served.has(id) ? id : id.startsWith("__optimistic__") ? "<optimistic>" : "<client>")

    const srv = server({ threadId, runs, history, failures })
    const client = await mount({ srv })
    await client.settle()
    for (const [k, input] of inputs.entries()) {
      const rt = client.host.runtime
      const last = input.messages?.at(-1)
      if (input.resume?.length) await rt.unstable_submitInterruptResponses(input.resume)
      else if (last?.role === "user") {
        rt.thread.composer.setText(typeof last.content === "string" ? last.content : last.content.map((c) => c.text ?? "").join(""))
        await rt.thread.composer.send()
      }
      for (let i = 0; i < 500 && srv.served() <= k; i++) await tick(20)
      await client.settle()
    }
    const live = client.snapshots.at(-1)
    failures.push(...stableIds(client.snapshots, label).map((p) => `stable ids: ${p}`))
    client.unmount()

    const reopened = await mount({ threadId, srv })
    await reopened.settle()
    failures.push(...sameThread(live, reopened.snapshots.at(-1), label).map((p) => `live != reloaded: ${p}`))
    reopened.unmount()

    const known = KNOWN[name]
    assert.deepEqual(failures, known?.failures ?? [], `${name}${known ? ` (known: ${known.reason})` : ""}:\n  ${failures.join("\n  ")}`)
  })
}
