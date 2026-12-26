// Run with node (22.18+) alongside the browser check in view-client-check.mjs.
import assert from "node:assert/strict"
import { test } from "node:test"
import { sandboxTransport } from "../src/sandbox/index.ts"

const origin = "https://views.example.org"

test("only messages from the chosen frame at the expected origin reach the bridge", async (t) => {
  const events = new EventTarget()
  globalThis.window = events
  t.after(() => { delete globalThis.window })
  const frame = { contentWindow: {} }
  const received = []
  const errors = []
  const transport = sandboxTransport(frame, origin)
  transport.onmessage = (msg) => received.push(msg)
  transport.onerror = (err) => errors.push(err)
  const note = { jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready" }
  const deliver = (source, origin, data) => events.dispatchEvent(Object.assign(new Event("message"), { source, origin, data }))
  await transport.start()
  deliver({}, origin, note)
  deliver(frame.contentWindow, "https://other.example.org", note)
  deliver(frame.contentWindow, origin, { jsonrpc: "2.0" })
  assert.equal(errors.length, 1)
  assert.deepEqual(received, [])
  deliver(frame.contentWindow, origin, note)
  await transport.close()
  deliver(frame.contentWindow, origin, note)
  assert.deepEqual(received, [note])
})

test("the target origin stays pinned on every send", async () => {
  const sent = []
  const frame = { contentWindow: { postMessage: (...args) => sent.push(args) } }
  const transport = sandboxTransport(frame, origin)
  const message = { jsonrpc: "2.0", method: "ui/notifications/initialized" }
  await transport.send(message)
  assert.deepEqual(sent, [[message, origin]])
  assert.throws(() => sandboxTransport(frame, "*"))
})
