// Our client (useAgentRuntime and useThreadState: react-ag-ui on assistant-ui, rendered by React in
// jsdom) against a live bridge whose agent replays a recording's harness side (agent/replay_test.go
// runs it). It does what the recording's page did, in order, through the client's own API: send a
// message (with the config options the page had set), answer the interrupts it is shown with the
// page's answers, run the page's tools (each answering as the page did), steer, fork, rename,
// delete, press Stop once the run had shown what the page had seen, open another thread. Thread ids
// are the harness's session ids, so they are the recording's. The harness side stalls if the client
// asks ACP for anything the page didn't. Then it checks:
//   - stable ids: a part, once shown, stays in a message with the same id
//   - live equals reloaded: the thread at the end equals the thread a new client opens
//   - an app tool call runs at most once, and never one an interrupt names
// usage: node client-check.mjs <scenario-dir> <bridge-base-url>
// Prints one JSON line: { ok, failures, expected } (expected: the scenario's KNOWN failures).
import { registerHooks } from "node:module"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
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
const { flushSync } = await import("react-dom")
const { createRoot } = await import("react-dom/client")
const { AssistantRuntimeProvider, AuiConfig, Tools } = await import("@assistant-ui/react")
const here = dirname(fileURLToPath(import.meta.url))
const { useAgentRuntime, useInterrupts, useThreadState, useAgentState, useSetConfigOption } = await import(join(here, "../src/index.ts"))
const { KNOWN, shape, stableIds, sameThread } = await import(join(here, "known.mjs"))

const [dir, base] = process.argv.slice(2)
// MODE: drop-error or drop-end (the first run's stream breaks after the answer's first words, by a
// network error or an early end: the client rejoins the run, as useDurableTakeover does), or
// reload-mid-turn (the page reloads while the agent waits on a page tool: the first client can't
// run it; a new one opens the thread, is given no run to rejoin, and runs nothing: the page before
// it may have run the tool, so the call shows unanswered until the user's next message).
const MODE = process.env.MODE ?? ""
const failures = []
// The verdict, one JSON line: ok when the failures are exactly the scenario's KNOWN ones (known.mjs).
const done = () => {
  const name = dir.split("/").filter(Boolean).at(-1) + (MODE ? ` (${MODE})` : "")
  const expected = KNOWN[name]?.failures ?? []
  console.log(JSON.stringify({ ok: JSON.stringify(failures) === JSON.stringify(expected), failures, expected }))
  process.exit(0)
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))
const rows = readFileSync(join(dir, "agui.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const reqs = rows.filter((r) => r.dir === "req")
const body = (q) => {
  try {
    return JSON.parse(q.body) ?? {}
  } catch {
    return {}
  }
}
const isRun = (q) => q.method === "POST" && (q.path === "/agent" || /^\/threads\/[^/]+\/runs$/.test(q.path))
const threadOf = (q) => decodeURIComponent(q.path.match(/^\/threads\/([^/?]+)/)?.[1] ?? "")
const textOf = (m) => (typeof m.content === "string" ? m.content : m.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"))
// The frames the page had read of request id by time t.
const readBy = (id, t) => rows.filter((r) => r.id === id && r.dir === "res" && r.t <= t).length

// The page's tools, each answering as the page did (its recorded result); running one the page
// never answered is a failure.
const runs = reqs.filter(isRun).map(body)
const results = new Map() // tool call id -> the page's result
for (const b of runs) {
  for (const m of b.messages ?? []) if (m.role === "tool") results.set(m.toolCallId, m.content)
}
const executed = new Map() // tool call id -> times run
// A tool call id the bridge made from a run id (<runId>-<n>) as the recording has it: the client's
// Nth run is the page's Nth.
const recordedRuns = runs.map((b) => b.runId)
const recordedId = (id) => {
  const k = runIds.findIndex((r) => id.startsWith(`${r}-`))
  return k < 0 || !recordedRuns[k] ? id : recordedRuns[k] + id.slice(runIds[k].length)
}
const withoutExecute = (kit) => Object.fromEntries(Object.entries(kit).map(([n, { execute, ...t }]) => (void execute, [n, t])))
const toolkit = (tools = []) => Object.fromEntries(
  tools.map((t) => [
    t.name,
    {
      description: t.description,
      parameters: t.parameters,
      execute: async (_args, { toolCallId }) => {
        executed.set(toolCallId, (executed.get(toolCallId) ?? 0) + 1)
        const r = results.get(toolCallId) ?? results.get(recordedId(toolCallId))
        if (r === undefined) failures.push(`the client ran app tool call ${toolCallId}, which the page never answered`)
        try {
          return JSON.parse(r)
        } catch {
          return r
        }
      },
    },
  ]),
)

// Ids the server gave (events, and messages in snapshots and thread reads); any other is the client's own.
const serverIds = new Set()
const named = new Set() // tool call ids an interrupt names: the client must never run them
const runIds = [] // the client's run ids (its own, random), in order
const served = (v) => {
  if (Array.isArray(v)) return v.forEach(served)
  if (!v || typeof v !== "object") return
  for (const i of v.outcome?.interrupts ?? []) if (i.toolCallId) named.add(i.toolCallId)
  if (v.type === "RUN_STARTED" && !runIds.includes(v.runId)) runIds.push(v.runId)
  for (const k of ["id", "messageId", "parentMessageId"]) if (typeof v[k] === "string") serverIds.add(v[k])
  for (const k of ["messages", "snapshot"]) if (v[k]) served(v[k])
}
// A server id made from a run id (the bridge's message ids are <runId>-<n>) names the run by its
// order, as the client's run ids differ every time.
const label = (id) => {
  if (clientIds.has(id) || !serverIds.has(id)) return id.startsWith("__optimistic__") ? "<optimistic>" : "<client>"
  const run = runIds.findIndex((r) => id.startsWith(`${r}-`))
  return run < 0 ? id : `run${run + 1}${id.slice(runIds[run].length)}`
}

// Frames each run stream has delivered, in the order the client made them.
const streams = [] // { path, frames }
const clientIds = new Set() // the user messages' ids the client made (the server keeps them as sent)
const requested = [] // each request's path, in order
const read = new Set() // the threads whose read (POST /threads/{id}) has answered
const counting = async (input, init) => {
  const path = new URL(typeof input === "string" ? input : input.url).pathname
  requested.push(path)
  try {
    for (const m of JSON.parse(init?.body ?? "null")?.messages ?? []) if (m.role === "user") clientIds.add(m.id)
  } catch {}
  const res = await fetch(input, init)
  if ((res.headers.get("content-type") ?? "").includes("application/json")) {
    await res.clone().json().then(served, () => {})
    if (/\/threads\/[^/]+$/.test(path)) read.add(decodeURIComponent(path.split("/").at(-1)))
    return res
  }
  if (!res.body || !(res.headers.get("content-type") ?? "").includes("text/event-stream")) return res
  const s = { path, frames: 0, done: false }
  streams.push(s)
  const [a0, b] = res.body.tee()
  let a = a0
  if (MODE.startsWith("drop-") && /\/runs$/.test(s.path) && streams.filter((x) => /\/runs$/.test(x.path)).length === 1) {
    // The page's connection breaks once the answer has begun; the run goes on on the server.
    const reader = a0.getReader()
    const dec = new TextDecoder()
    let seen = ""
    a = new ReadableStream({
      async pull(c) {
        const { value, done } = await reader.read()
        if (done) return c.close()
        c.enqueue(value)
        seen += dec.decode(value)
        if (seen.includes('"TEXT_MESSAGE_CONTENT"')) {
          void reader.cancel()
          if (MODE === "drop-error") c.error(new TypeError("network error"))
          else c.close()
        }
      },
    })
  }
  void (async () => {
    const reader = b.getReader()
    const dec = new TextDecoder()
    let buf = ""
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ done: true }))
      if (done) {
        s.done = true
        break
      }
      buf += dec.decode(value)
      let i
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const data = buf.slice(0, i).split("\n").find((l) => l.startsWith("data:"))
        if (data) {
          s.frames++
          try {
            served(JSON.parse(data.slice(5)))
          } catch {}
        }
        buf = buf.slice(i + 2)
      }
    }
  })()
  return new Response(a, { status: res.status, statusText: res.statusText, headers: res.headers })
}

async function mount(threadId, kit) {
  const host = {}
  const snapshots = []
  function App({ kit }) {
    const agent = useAgentRuntime({ url: base, threadId, toolkit: kit, fetch: counting })
    host.agent = agent
    host.runtime = agent.runtime
    return createElement(AssistantRuntimeProvider, { runtime: agent.runtime, config: AuiConfig({ tools: Tools({ toolkit: kit }) }) }, createElement(Page))
  }
  function Page() {
    const a = host.agent
    useThreadState(base, a.threadId, a.fetch, a.onSuggestions, a.onError, a.onReconnecting, a.opening)
    host.interrupts = useInterrupts()
    host.state = useAgentState()
    host.setOption = useSetConfigOption()
    return null
  }
  const root = createRoot(dom.window.document.createElement("div"))
  root.render(createElement(App, { kit }))
  await tick(20)
  const record = () => snapshots.push(shape(host.runtime.thread.getState().messages))
  const unsubscribe = host.runtime.thread.subscribe(record)
  record()
  return {
    host,
    snapshots,
    setToolkit(kit) {
      flushSync(() => root.render(createElement(App, { kit })))
    },
    // Until nothing changes for a while and no run is going, within 20 s: a run that never ends fails.
    async settle(what = "the thread") {
      const end = Date.now() + 20000
      for (let quiet = 0; quiet < 10; ) {
        if (Date.now() > end) {
          failures.push(`${what} never settled: still ${host.runtime.thread.getState().isRunning ? "running" : "changing"}`)
          trace()
          return
        }
        const n = snapshots.length
        await tick(20)
        quiet = snapshots.length === n && !host.runtime.thread.getState().isRunning ? quiet + 1 : 0
      }
    },
    unmount() {
      unsubscribe()
      root.unmount()
    },
  }
}

const until = async (cond, what, ms = 20000) => {
  for (const end = Date.now() + ms; Date.now() < end; await tick(20)) if (cond()) return true
  failures.push(`timed out waiting for ${what}`)
  trace()
  return false
}

const timer = setTimeout(() => {
  failures.push("the scenario did not finish in 90s")
  done()
}, 90000)
// CLIENT_TRACE=1: the thread at the end, and the tool calls run.
const trace = () =>
  process.env.CLIENT_TRACE &&
  console.error(JSON.stringify({ thread: client.snapshots.at(-1)?.map((m) => `${m.role} ${m.id} ${m.parts.map((p) => p.toolCallId ?? p.name ?? p.type).join(",")}`), executed: [...executed], interrupts: client.host.interrupts }))

// The page's first thread: the one it opened (a read), or a new one.
const first = reqs.find((q) => isRun(q) || /^\/threads\/[^/]+$/.test(q.path))
const opened = first && !isRun(first) ? threadOf(first) : undefined
let tools = runs[0]?.tools
let kit = toolkit(tools)
let client = await mount(opened, MODE === "reload-mid-turn" ? withoutExecute(kit) : kit)
if (opened) await until(() => read.has(opened), `the opened thread ${opened} to load`) // its first read loads its session
let reloaded = MODE !== "reload-mid-turn"
await client.settle()
const thread = () => client.host.agent.threadId
let lastRun // { q, stream }

for (const [k, q] of reqs.entries()) {
  if (process.env.CLIENT_TRACE) console.error(`step ${k}: ${q.method} ${q.path}`)
  const rt = client.host.runtime
  const later = reqs.slice(k + 1)
  if (isRun(q)) {
    const b = body(q)
    // Offer tools when the page did. In claude-27, adding update_artifact on the second
    // turn is what triggers the MCP tools/list_changed the recorded agent waits for.
    if (JSON.stringify(b.tools) !== JSON.stringify(tools)) {
      tools = b.tools
      kit = toolkit(tools)
      client.setToolkit(kit)
    }
    if (b.threadId && thread() && b.threadId !== thread()) await rt.threads.switchToThread(b.threadId)
    for (const o of b.state?.configOptions ?? []) {
      const now = client.host.state?.configOptions?.find((c) => c.id === o.id)
      if (now && now.currentValue !== o.currentValue) client.host.setOption(o.id, o.currentValue)
    }
    await tick(20)
    const last = b.messages?.at(-1)
    if (b.resume?.length) {
      const shown = client.host.interrupts ?? []
      if (shown.length !== b.resume.length) failures.push(`shown ${shown.length} interrupts, the page answered ${b.resume.length}`)
      // Answered as a click does: the resumed run goes on (it may run until a Stop, the next step).
      void rt.unstable_submitInterruptResponses(b.resume.map((r, i) => ({ ...r, interruptId: shown[i]?.id ?? r.interruptId }))).catch((e) => failures.push(`answering the interrupts failed: ${e?.message ?? e}`))
    } else if (last?.role === "user" && !(b.messages ?? []).slice(0, -1).some((m) => m.id === last.id)) {
      // The page's attachments, as the files the user attached: an image, or a text file (which the
      // page sends as its text in an <attachment> tag).
      const parts = typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content
      for (const c of parts.slice(1)) {
        const text = c.type === "text" && c.text.match(/^<attachment name="([^"]+)">\n([\s\S]*)\n<\/attachment>$/)
        if (c.type === "image" && c.source?.type === "data")
          await rt.thread.composer.addAttachment(new dom.window.File([Buffer.from(c.source.value, "base64")], c.metadata?.filename ?? "image", { type: c.source.mimeType }))
        else if (text) await rt.thread.composer.addAttachment(new dom.window.File([text[2]], text[1], { type: "text/plain" }))
        else failures.push(`the page sent a ${c.type} part this check can't attach`)
      }
      rt.thread.composer.setText(parts[0].text)
      await rt.thread.composer.send()
    } // else: the page's tool results, which the client sends by itself
    // This run is the page's n-th (the client starts one with the page's tool results by itself,
    // maybe before this point).
    const n = reqs.slice(0, k + 1).filter(isRun).length
    const runStreams = () => streams.filter((s) => /\/runs$|\/agent$/.test(s.path))
    if (!(await until(() => runStreams().length >= n, `run ${k} (${q.path}) to start`))) break
    lastRun = { q, stream: runStreams()[n - 1] }
    if (!reloaded) {
      // The page reloads mid-turn: once the run's stream ends with the page tool's call pending.
      await until(() => lastRun.stream.done, "the first run's stream to end")
      const id = thread()
      client.unmount()
      client = await mount(id, kit)
      reloaded = true
      await client.settle()
      break // the recording goes on with the tool's result, which a reopened page does not send
    }
    // Stop or a steer comes once the run showed what the page had seen; else the run runs out.
    if (!later.some((n) => /\/cancel|\/steer$/.test(n.path) && !later.slice(0, later.indexOf(n)).some(isRun))) await client.settle()
  } else if (/\/cancel/.test(q.path) || /\/steer$/.test(q.path)) {
    if (!lastRun) {
      failures.push(`${q.path}: the page had no run open`)
      break
    }
    await until(() => lastRun.stream.frames >= readBy(lastRun.q.id, q.t), `the run to show what the page had seen before ${q.path}`)
    if (/\/cancel/.test(q.path)) {
      const sent = requested.filter((p) => p.endsWith("/cancel")).length
      rt.thread.cancelRun()
      await until(() => requested.filter((p) => p.endsWith("/cancel")).length > sent, "Stop to cancel the run (POST /cancel)")
      await client.settle("the stopped run")
    }
    else {
      // Taken or not as it was for the page (a steer while the agent is idle is refused).
      const recorded = rows.find((r) => r.id === q.id && r.dir === "res")
      const want = recorded ? JSON.parse(recorded.frame).steered : true
      const got = await client.host.agent.steer(textOf(body(q).messages.at(-1)))
      if (got !== want) failures.push(`a steer the page sent was ${got ? "" : "not "}taken (for the page: ${want ? "" : "not "}taken)`)
    }
    await client.settle()
  } else if (/\/fork$/.test(q.path)) {
    await client.host.agent.fork(threadOf(q))
    await client.settle()
  } else if (/\/title$/.test(q.path)) {
    await rt.threads.getItemById(threadOf(q)).rename(body(q).title)
    await client.settle()
  } else if (q.method === "DELETE") {
    await rt.threads.getItemById(threadOf(q)).delete()
    await client.settle()
  } else if (/^\/threads\/[^/]+$/.test(q.path) && thread() && threadOf(q) !== thread() && k > 0) {
    await rt.threads.switchToThread(threadOf(q))
    await until(() => read.has(threadOf(q)), `the opened thread ${threadOf(q)} to load`)
    await client.settle()
  } else if (/\/mcp-apps$/.test(q.path)) {
    failures.push("the page read an MCP app's view (POST /mcp-apps), which this check doesn't render yet")
  }
}
await client.settle()
const live = client.snapshots.at(-1) ?? []
trace()
const liveStatus = client.host.runtime.thread.getState().messages.at(-1)?.status?.type
const threadId = thread()
client.unmount()

for (const p of stableIds(client.snapshots, label)) failures.push(`stable ids: ${p}`)

if (threadId) {
  const reopened = await mount(threadId, kit)
  await reopened.settle()
  const reloaded = reopened.snapshots.at(-1) ?? []
  reopened.unmount()
  failures.push(...sameThread(live, reloaded, label).map((p) => `live != reloaded: ${p}`))
  // And each message's text, where the two threads have the same message.
  const text = (m) => m.parts.filter((p) => p.type === "text").map((p) => p.text).join("")
  for (const m of live) {
    const r = reloaded.find((x) => (x.aguiId ?? x.id) === (m.aguiId ?? m.id))
    if (r && text(r) !== text(m)) failures.push(`live != reloaded text: ${m.role} ${label(m.aguiId ?? m.id)}: ${JSON.stringify(text(m).slice(0, 120))} live, ${JSON.stringify(text(r).slice(0, 120))} reloaded`)
  }
  if (MODE.startsWith("drop-")) {
    // The answer is whole, and done. (The replayed harness answers at once, so the run has ended by
    // the time the stream breaks: the client gets the rest from the thread, not a rejoin.)
    const text = (t) => t.at(-1)?.parts.filter((p) => p.type === "text").map((p) => p.text).join("") ?? ""
    if (text(live) !== text(reloaded)) failures.push(`the rejoined answer ${JSON.stringify(text(live))} is not the whole answer ${JSON.stringify(text(reloaded))}`)
    if (liveStatus !== "complete") failures.push(`the rejoined answer ends ${liveStatus}, not complete`)
  }
  // Reopened while the agent waits on the page tool, the thread has no run to rejoin, and the tool does not run.
  if (MODE === "reload-mid-turn" && streams.some((x) => /\/stream$/.test(x.path))) failures.push("the reopened client rejoined the run that waits on the page tool (GET /threads/{id}/stream)")
  if (MODE === "reload-mid-turn" && executed.size !== 0) failures.push(`the page tool ran for ${executed.size} calls in a reopened page`)
  if (MODE === "reload-mid-turn" && !live.some((m) => m.parts.some((p) => p.toolCallId))) failures.push("the reopened page does not show the unanswered call")
}
for (const [id, n] of executed) {
  if (n > 1) failures.push(`app tool call ${id} ran ${n} times`)
  if (named.has(id)) failures.push(`app tool call ${id} ran though an interrupt names it`)
}
clearTimeout(timer)
done()
