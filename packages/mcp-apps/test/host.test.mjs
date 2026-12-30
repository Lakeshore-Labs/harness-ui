import test from "node:test"
import assert from "node:assert/strict"
import { connectFrame, readApp, visibleTo, RESOURCE_MIME_TYPE as mimeType } from "../src/index.ts"

const uri = "ui://example/shelf"

test("requires the requested UI resource and the app MIME type", async () => {
  const contents = [
    { uri: uri + "/other", mimeType, text: "other" },
    { uri, mimeType: "text/html", text: "not an app" },
  ]
  const client = { readResource: async () => ({ contents }) }
  assert.equal(await readApp(client, uri), undefined)
  contents.pop()
  assert.equal(await readApp(client, uri), undefined)
})

test("reads a UTF-8 blob and follows resource pages for missing CSP", async () => {
  const meta = { csp: { resourceDomains: ["https://assets.example"] } }
  const client = {
    readResource: async () => ({ contents: [{ uri, blob: Buffer.from("<p>café</p>").toString("base64") }] }),
    listResources: async (p) =>
      p?.cursor === "next"
        ? { resources: [{ uri, mimeType, _meta: { ui: meta } }] }
        : { resources: [], nextCursor: "next" },
  }
  assert.deepEqual(await readApp(client, uri), { html: "<p>café</p>", meta })
})

test("uses the metadata on the actual view in preference to the listing", async () => {
  const meta = { prefersBorder: false }
  const client = {
    readResource: async () => ({ contents: [{ uri, mimeType, text: "app", _meta: { ui: meta } }] }),
    listResources() {
      assert.fail()
    },
  }
  assert.deepEqual(await readApp(client, uri), { html: "app", meta })
})

test("a declared audience limits visibility", () => {
  const tool = { _meta: { ui: { visibility: ["app"] } } }
  assert.equal(visibleTo(tool, "model"), false)
  assert.equal(visibleTo(tool, "app"), true)
  assert.equal(visibleTo({}, "app"), true)
  assert.equal(visibleTo({}, "model"), true)
})

function setup(t) {
  const listeners = new Set()
  globalThis.location = new URL("https://host.example")
  globalThis.window = {
    setTimeout,
    clearTimeout,
    addEventListener: (_, fn) => listeners.add(fn),
    removeEventListener: (_, fn) => listeners.delete(fn),
  }
  t.after(() => {
    delete globalThis.window
    delete globalThis.location
  })
  const source = { postMessage() {} }
  const frame = { contentWindow: source, setAttribute() {} }
  const sandbox = "https://sandbox.example"
  const send = (origin = sandbox, from = source) => {
    for (const f of listeners)
      f({
        origin,
        source: from,
        data: { method: "ui/notifications/sandbox-proxy-ready" },
        stopImmediatePropagation() {},
      })
  }
  const bridge = {
    async connect() {},
    async close() {},
    async sendSandboxResourceReady() {},
    async oncalltool(p) {
      return p.name
    },
  }
  return { frame, bridge, sandbox, send, listeners }
}

test("a frame cannot initialize on the host or send from another origin", (t) => {
  const { frame, bridge, sandbox, send, listeners } = setup(t)
  let error
  const options = {
    sandbox,
    resource: { html: "app" },
    onError: (e) => {
      error = e
    },
  }
  assert.throws(() => connectFrame(frame, bridge, { ...options, sandbox: location.href }), /separate/)
  const dispose = connectFrame(frame, bridge, options)
  send(sandbox, {})
  assert.equal(error, undefined)
  send("https://other.example")
  assert.match(error.message, /changed origin/)
  assert.equal(listeners.size, 0)
  dispose()
})

test("view calls check later pages and honor changes to visibility", async (t) => {
  const { frame, bridge, sandbox, send } = setup(t)
  const visibility = ["app"]
  const client = {
    listTools: async (p) =>
      p?.cursor === "next"
        ? { tools: [{ name: "read", _meta: { ui: { visibility } } }] }
        : { tools: [], nextCursor: "next" },
  }
  const ready = Promise.withResolvers()
  const close = connectFrame(frame, bridge, {
    sandbox,
    client,
    resource: { html: "app" },
    onError: ready.reject,
    onConnected: ready.resolve,
  })
  send()
  await ready.promise
  const extra = { mcpReq: { signal: new AbortController().signal } }
  assert.equal(await bridge.oncalltool({ name: "read" }, extra), "read")
  visibility[0] = "model"
  await assert.rejects(bridge.oncalltool({ name: "read" }, extra), /may call/)
  await assert.rejects(bridge.oncalltool({ name: "unknown" }, extra), /may call/)
  close()
})
