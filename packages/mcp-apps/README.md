# MCP Apps host

This package hosts [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview)
using the official MCP client and AppBridge. It has no dependency on the chat UI.
Use the same `@modelcontextprotocol/client` and `@modelcontextprotocol/ext-apps` versions
as your host. The React entry also takes React 19 as a peer.

## Render a completed call

```tsx
import { McpApp } from "@lakeshore-labs/mcp-apps/react"

<McpApp
  endpoint={endpoint}
  sandbox={sandbox}
  tool={tool}
  input={args}
  result={result}
  fallback={<pre>{JSON.stringify(result, null, 2)}</pre>}
/>
```

Pass the tool from `tools/list`, its arguments and its complete `tools/call` result.
The component opens the tool's `ui://` resource and sends the input and result after
initialization. It never invokes the original tool on mount. A missing view or failed
load uses the fallback. Set the frame width in the host's CSS.

Use an authenticated Streamable HTTP endpoint scoped to one upstream server and
account. The server must authorize every call and resource read. Keep credentials in
the host. The view receives tool input and output, including extension metadata.

Serve the [sandbox proxy](../../sandbox/) on a separate origin you control and allow
only that origin in the host's `frame-src`. Pass the full sandbox page URL. Its
`frame-ancestors` and the sandbox handler's host list should allow the host origin.
The shared code passes the resource's CSP and permissions to the proxy.

## Supply your own host

Use `readApp(client, uri)` and `connectFrame(frame, bridge, options)` for a chat
pane or window. The host supplies its own AppBridge, callbacks and presentation.
When the view closes, call the returned cleanup function and close your bridge.
With a client, view calls check live app visibility on each request. With a custom
handler, enforce that check in the handler. Use `visibleTo(tool, "model")` when
building the model's tool list.

Run `pnpm -C packages/mcp-apps test` and `pnpm -C packages/mcp-apps typecheck` from
the repository root.
