// The page tools (definitions.ts) offered from a framed page on its ext-apps App (MCP Apps, App-Provided
// Tools), for its host to list and call: the snapshot and its refs are the frame's own document.
// Apart from tools.tsx so that only a framed page loads the MCP client, which ext-apps takes as a peer.
import type { App } from "@modelcontextprotocol/ext-apps"
import { fromJsonSchema } from "@modelcontextprotocol/client"
import { pageToolDefinitions } from "@harness-ui/ui/page/definitions"

// The tools Playwright MCP marks readOnly (type "readOnly", its readOnlyHint); the rest are "input".
const READ_ONLY = new Set(["browser_snapshot", "browser_take_screenshot"])
type Part = { type: "text"; text: string } | { type: "image"; source: { value: string; mimeType: string } }

/** Registers the page tools on the frame's App: each keeps its name, description and input schema
 *  (through the SDK's fromJsonSchema, which validates a call's arguments against it), and answers
 *  as MCP content: text, and the screenshot's image. Call it before app.connect(), so registerTool
 *  declares the tools capability (listChanged). */
export function offerPageTools(app: App) {
  for (const [name, tool] of Object.entries(pageToolDefinitions)) {
    const inputSchema = fromJsonSchema<Record<string, unknown>>({ ...tool.parameters, title: tool.title } as Parameters<typeof fromJsonSchema>[0])
    app.registerTool(name, { description: tool.description, inputSchema, annotations: { readOnlyHint: READ_ONLY.has(name) } }, async (args) => {
      const out = (await tool.execute(args as never)) as string | Part[]
      const parts = typeof out === "string" ? [{ type: "text", text: out } as const] : out
      return { content: parts.map((p) => (p.type === "text" ? p : { type: "image", data: p.source.value, mimeType: p.source.mimeType })) }
    })
  }
}
