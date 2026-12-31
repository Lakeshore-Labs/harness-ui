---
name: harness-ui-integration
description: Embed an ACP coding agent in a Go and React app with Harness UI. Use for Pi Durable with Modelbox, AG-UI threads, streaming replies, approval cards, per-session MCP servers and page tools.
---

# Embed Harness UI

## Connect a page to an existing agent

Use the base URL of the host's thread routes. Give the chat a parent with
a height. The full chat includes the thread list, composer and tool UI.

```tsx
import { AgentChat } from "@harness-ui/ui"

export function Assistant() {
  return <div className="h-full"><AgentChat url="/agent" /></div>
}
```

For a custom layout, wrap `AgentThread` in `AgentProvider`. For a custom
runtime view, use `useAgentRuntime` from `@harness-ui/react`. Reuse the
existing provider when adding controls inside a chat.

Pin `@harness-ui/react` (packages/agent-react) and `@harness-ui/ui`
(packages/ui) to the same revision. Install `@lakeshore-labs/mcpbox` as
a direct peer using the UI package's development pin. In a Tailwind
and shadcn app import `@harness-ui/ui/components.css` in the theme
stylesheet. Use `@harness-ui/ui/globals.css` for a standalone theme.

## Provide the thread routes in Go

Use the `agent` and `server` packages under `github.com/Lakeshore-Labs/harness-ui`.
For a host-owned ACP subprocess use `agent.Start` with an absolute
`Options.Cwd`. Its context bounds initialization. Call `Process.Close`
on shutdown. For an existing ACP transport use `agent.New`.

Mount `server.Handler(resolve, threads)` at `/agent/` with `/agent` stripped.
Resolve the agent from the authenticated request. For a shared agent,
supply `server.Threads` callbacks to restrict both listing and access and
record creations and deletions. An empty `Threads` allows every thread.
The separate `server.AGUI` endpoint accepts a session in the request body
and does not apply those thread callbacks.

Use `Options.Open` for caller-specific MCP servers and instructions when
a session opens or reopens. For browser tools, set `Options.AppTools`
and supply the React `toolkit`. Let the bridge carry tool results and
approvals through the agent session.

## Use Pi Durable with Modelbox

The page connects to Harness UI. Pi Durable runs the agent loop and calls
Modelbox for each model request. In the Go host, import
`github.com/Lakeshore-Labs/pi-durable-go` as `durable`. Use `cfg.Storage`
for local history or `cfg.Database` with `cfg.Instance` for Postgres.
Set `cfg.Transport` and `cfg.Models` as shown in `modelbox-integration`.

```go
engine, err := durable.Start(ctx, cfg)
if err != nil {
    return err
}
defer engine.Close()
a, err := agent.New(ctx, engine, agent.Options{Cwd: workspace})
if err != nil {
    return err
}
```

Return `a` from the thread handler's resolver. Keep the context and
engine alive for the server's lifetime. The thread ID is Pi's session
ID. For a shared agent, record the owner in `server.Threads.Created`
and use the same record in `Threads.Allow` and Modelbox's `Route`.
