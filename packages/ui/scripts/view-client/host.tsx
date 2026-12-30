// A host that gives MCP App views its own MCP client (view-client-check.mjs): a stub MCP server in
// this page, reached by the SDK's Client over its InMemoryTransport. ?sandbox= is the sandbox proxy
// page. By default the chat (AgentProvider with mcpAppsClient, its routes stubbed by the check);
// with ?outside, one view drawn outside any thread (McpAppView), from an mcp-apps activity's data; with ?noinput
// too, its call took no arguments.
// The check reads window.asked (each server the host was asked a client for) and window.served
// (each request the stub server answered).
import { useAssistantTool } from "@assistant-ui/react"
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { createRoot } from "react-dom/client"
import * as ui from "@harness-ui/ui" // by name below, so the thread draws without McpAppView too

type Message = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: Record<string, unknown> }
declare global {
  interface Window {
    asked: unknown[]
    served: { method: string; params?: Record<string, unknown> }[]
  }
}
window.asked = []
window.served = []

const params = new URLSearchParams(location.search)
const sandbox = params.get("sandbox")!

// The view: it initializes, and calls a tool of its server when told (window.call).
const html = `<!doctype html><html><body><p>stub app</p><script>
let next = 1
const pending = new Map()
const request = (method, params) => new Promise((done) => { const id = next++; pending.set(id, done); parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*") })
window.notes = []
addEventListener("message", (e) => { const m = e.data; if (m && m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } else if (m && m.method) window.notes.push(m) })
window.call = (name) => request("tools/call", { name, arguments: {} })
window.read = (uri) => request("resources/read", { uri })
request("ui/initialize", { appInfo: { name: "check", version: "0" }, appCapabilities: {}, protocolVersion: "2026-01-26" }).then((r) => {
  window.initialized = r
  parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, "*")
})
</script></body></html>`

// The server: get-time (its UI; both may call it), app-only (the app's), model-only (the model's only).
const URI = "ui://stub/view.html"
const tools = [
  { name: "get-time", title: "Get time", inputSchema: { type: "object" }, _meta: { ui: { resourceUri: URI } } },
  { name: "app-only", inputSchema: { type: "object" }, _meta: { ui: { visibility: ["app"] } } },
  { name: "model-only", inputSchema: { type: "object" }, _meta: { ui: { visibility: ["model"] } } },
]
function answer(m: Message): unknown {
  switch (m.method) {
    case "initialize":
      return { protocolVersion: m.params?.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: "stub", version: "0" } }
    case "tools/list":
      return { tools }
    case "tools/call":
      return { content: [{ type: "text", text: `called ${m.params?.name as string}` }] }
    case "resources/list":
      return { resources: [{ uri: URI, name: "view", mimeType: "text/html;profile=mcp-app", _meta: { ui: { prefersBorder: false } } }] }
    case "resources/read":
      return { contents: [{ uri: m.params?.uri, mimeType: "text/html;profile=mcp-app", text: html }] }
    default:
      return {}
  }
}
async function connect() {
  const [ours, theirs] = InMemoryTransport.createLinkedPair()
  theirs.onmessage = (message) => {
    const m = message as Message
    if (m.id === undefined || !m.method) return // a notification, or an answer
    window.served.push({ method: m.method, params: m.params })
    void theirs.send({ jsonrpc: "2.0", id: m.id, result: answer(m) } as never)
  }
  await theirs.start()
  const client = new Client({ name: "check-host", version: "0" })
  await client.connect(ours)
  return client
}

// Host tools can also begin with app_. A second registration for this name breaks the thread.
const move = { toolName: "app_move", description: "Move in host", parameters: { type: "object" as const }, execute: async () => "host" }
function HostTool() {
  useAssistantTool(move)
  return null
}

const root = createRoot(document.getElementById("root")!)
if (params.has("outside"))
  root.render(
    <ui.McpAppView
      app={{ serverId: "stub", resourceUri: URI, toolCallId: "call-1", result: { content: [{ type: "text", text: "12:00" }] } }}
      input={params.has("noinput") ? {} : { zone: "UTC" }} // ?noinput: a tool called with no arguments
      toolName="get-time"
      client={connect()}
      sandboxUrl={sandbox}
    />
  )
else
  root.render(
    <ui.AgentProvider
      url="/agent"
      mcpApps
      mcpAppsSandboxUrl={sandbox}
      mcpAppsClient={(server) => {
        window.asked.push(server)
        return connect()
      }}
      pageTools={false}
    >
      <HostTool />
      <div style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
        <ui.AgentThread />
      </div>
    </ui.AgentProvider>
  )
