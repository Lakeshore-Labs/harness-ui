// A thread waiting on an approval does not block another thread's runs (appbox). @ag-ui/client refuses a run while
// its agent holds pending interrupts the run doesn't resume (AbstractAgent.onInitialize: "Thread has N pending
// interrupt(s) not addressed by resume"), and the page has one agent for all its threads (DurableHttpAgent), so the
// interrupts are the open thread's: switching threads leaves them behind. A paused thread reopened gets them again
// from its run, which the client rejoins (GET /threads/{id}/stream ends with the interrupt).
// usage: node --test test/*.test.mjs
import { registerHooks } from "node:module"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import assert from "node:assert/strict"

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
const { DurableHttpAgent } = await import(join(dirname(fileURLToPath(import.meta.url)), "../src/durable-agent.ts"))

test("a pending interrupt in one thread does not refuse another thread's run", { timeout: 10000 }, async () => {
  const sse = (events) =>
    new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })
  const agent = new DurableHttpAgent({ baseUrl: "http://bridge.test", threadId: "a" })
  agent.setFetch(async (url) => {
    const thread = new URL(url).pathname.split("/")[2]
    return sse([
      { type: "RUN_STARTED", threadId: thread, runId: "r" },
      { type: "RUN_FINISHED", threadId: thread, runId: "r", outcome: { type: "success" } },
    ])
  })
  // Thread a's run ended waiting for the user to approve a tool call.
  agent.pendingInterrupts = [{ id: "a-1", reason: "tool_call", toolCallId: "call-1" }]
  agent.open("b")
  const error = await agent.runAgent({ runId: "r" }).then(() => undefined, (e) => e)
  assert.equal(error, undefined, `thread b's run was refused: ${error?.message}`)
})

test("a paused thread switched back to gets its interrupt again from the run it rejoins", { timeout: 10000 }, async () => {
  const sse = (events) =>
    new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })
  const interrupt = { id: "a-1", reason: "tool_call", toolCallId: "call-1" }
  const agent = new DurableHttpAgent({ baseUrl: "http://bridge.test", threadId: "a" })
  agent.setFetch(async (url, init) => {
    const path = new URL(url).pathname
    // Thread a's run, rejoined (GET /stream): it ends waiting on the approval.
    if (path === "/threads/a/stream")
      return sse([
        { type: "RUN_STARTED", threadId: "a", runId: "r1" },
        { type: "RUN_FINISHED", threadId: "a", runId: "r1", outcome: { type: "interrupt", interrupts: [interrupt] } },
      ])
    const body = JSON.parse(init.body)
    return sse([
      { type: "RUN_STARTED", threadId: body.threadId, runId: body.runId },
      { type: "RUN_FINISHED", threadId: body.threadId, runId: body.runId, outcome: { type: "success" } },
    ])
  })
  agent.pendingInterrupts = [interrupt]
  agent.open("b")
  agent.open("a")
  await agent.connectAgent({ runId: "r1" })
  assert.deepEqual(agent.pendingInterrupts.map((i) => i.id), ["a-1"], "the rejoined run gives the thread its interrupt")
  const error = await agent.runAgent({ runId: "r2", resume: [{ interruptId: "a-1", status: "resolved", payload: { approved: true } }] }).then(() => undefined, (e) => e)
  assert.equal(error, undefined, `answering it was refused: ${error?.message}`)
})
