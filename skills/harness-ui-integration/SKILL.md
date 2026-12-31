---
name: harness-ui-integration
description: Embed an ACP coding agent such as Codex in a Go and React app. Use for chat, private threads, streaming, tool approvals and per-session MCP tools.
---

# Embed Harness UI

## Show chat

If the host already serves thread routes, add just the page. `AgentChat`
includes the thread list, composer, streaming and approvals. Its parent
needs a height. With `<base href="/preview/">` the URL below resolves
to `/preview/agent` even on a nested page.

```tsx
import { AgentChat } from "@harness-ui/ui"

export default function Chat() {
  const url = new URL("agent", document.baseURI).href
  return <div className="h-dvh"><AgentChat url={url} /></div>
}
```

Without a base element, pass the actual mount URL. Import
`@harness-ui/ui/components.css` in an existing Tailwind and shadcn theme,
or `@harness-ui/ui/globals.css` for a standalone theme.

## Serve chat

On Unix, start the configured ACP command once at server startup. This
example uses Codex, an absolute project directory `dir`, an authenticated
`mux` and the app's `server.Threads` policy. Import `agent` and `server`
from `github.com/Lakeshore-Labs/harness-ui`.

```go
cmd := exec.Command("codex-acp")
cmd.Dir = dir
opts := agent.Options{Cwd: dir}
p, err := agent.Start(ctx, cmd, opts)
if err != nil {
	return err
}
defer p.Close() // In the function that serves until shutdown.

resolve := func(*http.Request) (*agent.Agent, error) { return p.Agent, nil }
chat := server.Handler(resolve, threads)
mux.Handle("/agent/", http.StripPrefix("/agent", chat))
```

Here the proxy strips `/preview`. If Go receives the full path, use
`mux.Handle("/preview/agent/", http.StripPrefix("/preview/agent", chat))`.

If setup returns before shutdown, register `p.Close` with the app's cleanup
hook instead of deferring it here. For an existing ACP transport, including
Pi Durable, use `agent.New`.

## Share a project

- **Threads.** Record ownership in `Created`, filter `List` with
  `p.Agent.ThreadsByID(ctx, ids)`, check `Allow` on every thread ID and
  remove records in `Deleted`. Empty callbacks expose all threads.
  Leave `server.AGUI` unmounted when relying on these checks.
- **Accounts.** One Codex process shares its sign-in. For separate accounts,
  have `resolve` pick the caller's agent. `Cwd` sets the starting directory
  and does not restrict file access.
- **Tools.** Set `opts.Open` before `agent.Start` for caller-specific MCP.
  Each time a session opens, use the verified caller in `ctx` to open fresh
  clients. A new thread has no ID yet. Return
  `agent.Session{Servers: map[string]*mcp.ClientSession{"project": client}}, nil`.
  Check `p.Agent.Initialized().AgentCapabilities.McpCapabilities.Acp`.
  If false, Harness UI closes those clients unused. For common MCP server
  definitions use `opts.MCPServers`. For page tools pair `opts.AppTools`
  with the React `toolkit`.

Use installed dependencies when present. For a new project, match
`@harness-ui/react` and `@harness-ui/ui` to one revision and use the UI
package's `@lakeshore-labs/mcpbox` development pin as a direct dependency.
