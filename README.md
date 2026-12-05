# harness-ui

A chat UI for any agent harness that speaks the [Agent Client Protocol](https://agentclientprotocol.com)
(ACP): Claude Code, Codex, Antigravity, Pi, and others. One Go library turns an ACP agent into
[AG-UI](https://docs.ag-ui.com) over HTTP. React packages built on [assistant-ui](https://www.assistant-ui.com)
and [shadcn/ui](https://ui.shadcn.com) give a web page the chat: threads, streaming, tool calls,
approvals, questions, plans, files changed, artifacts, and generative UI.

```text
browser (React, assistant-ui)  ── AG-UI over HTTP ──  harness-ui (Go)  ── ACP over stdio ──  harness
packages/ui, packages/agent-react                       agent, server                           Claude Code, Codex, Antigravity, Pi
```

There are no harness-specific code paths. It follows the two protocols, so a harness that
speaks ACP works.

## Use it

### Run four harnesses together

The [workbench example](examples/workbench/README.md) runs Claude Code, Codex, Pi and Antigravity side by side. After installing the adapters and signing in, run `make workbench` and open the printed local address.

### Run it on a harness

`harness-ui` starts an ACP agent and serves the UI and the agent from one port. Give the agent's
command after `--`; flags go before it.

```sh
make build                                                                  # the UI, then bin/harness-ui
bin/harness-ui -cwd ~/my-project -- npx -y @agentclientprotocol/claude-agent-acp
# harness-ui on http://localhost:8100
```

Open the address. The UI is at `/` and the agent's routes are under `/agent`.

Any other AG-UI client (CopilotKit, AG-UI's dojo, `HttpAgent`) can use the harness too: point it at
`http://localhost:8100/agent`, or keep the URL it already has with `-addr` and `-agui <path>`.

Harnesses' ACP commands (harness-ui knows none of them; any ACP agent works):

| Harness | Command after `--` | Needs |
|---|---|---|
| Claude Code | `npx -y @agentclientprotocol/claude-agent-acp` | Node; your Claude Code login, or `ANTHROPIC_API_KEY` |
| Codex | `npx -y @agentclientprotocol/codex-acp` | Node; your Codex login, or `CODEX_API_KEY` / `OPENAI_API_KEY` with `-auth api-key` |
| Antigravity | `agy acp` | Antigravity CLI (`agy`); sign in once with `agy acp --login` |
| Pi | `npx -y @openma/pi-acp` | Node; Pi's own config and sign-in (`~/.pi/agent`) |
| Pi Durable | `go run github.com/Lakeshore-Labs/pi-durable-go/cmd/pi-durable@latest` | Go (`GOPRIVATE=github.com/Lakeshore-Labs` until it is public); a model and its key, as [pi-durable-go](https://github.com/Lakeshore-Labs/pi-durable-go) describes |

Each harness's tools act on this machine, as you, starting in `-cwd`.

A signed-out harness can be signed in from the page: it offers the harness's own methods (ACP
`authMethods`), such as Codex's ChatGPT device code, Pi's (pi-acp) provider logins, or Claude's
subscription login, which the CLI runs as the harness's own login command.

Over plain HTTP, browsers open at most six connections to one host, and each open chat tab keeps
up to three streaming (its thread's state, a run, a rejoined run). With several tabs on one
`harness-ui`, requests queue behind those streams. Behind HTTPS (HTTP/2, as any deployed host
serves it) there is no such limit.

Flags:

| Flag | Default | Meaning |
|---|---|---|
| `-addr` | `:8100` | Listen address |
| `-agui` | `/agent` | Plain AG-UI endpoint path (`POST` a `RunAgentInput`) |
| `-cwd` | `.` | The agent's working directory |
| `-system "<text>"`, `-system-file <path>` | | Instructions added to the harness's own (ACP's session system prompt, append mode). Claude Code, Codex and Pi Durable take it; a harness that doesn't advertise it refuses to start |
| `-mcp "name command args..."` | | A stdio MCP server for every session; repeatable |
| `-mcp-serve "name command args..."`, `"name https://..."` | | An MCP server served through the bridge so its tools' own UI shows; repeatable (an HTTP server's bearer token comes from `$MCP_SERVE_TOKEN`) |
| `-app-tools` | `web` | The MCP server name the agent sees the page's own tools under (`""`: none) |
| `-local` | off | Answer the agent's ACP file and terminal requests on this machine (development only) |
| `-auth` | | Sign the agent in with this auth method first (ACP `authenticate`, one the agent advertises), e.g. Codex's `api-key` |

### Embed it in your app

#### Go server

The Go side is two packages. A host builds an `agent.Agent` on the harness's stdio, then mounts
`server.Handler`:

```go
import (
	"context"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/server"
)

a, err := agent.New(ctx, harnessStdio, agent.Options{
	Cwd:      "/srv/workspace",                 // absolute
	AppTools: &mcp.Implementation{Name: "web"}, // the page's own tools, if any
	Open: func(ctx context.Context, sessionID string) (agent.Session, error) {
		return agent.Session{Servers: hostServers}, nil // your MCP tools for this session
	},
})
mux.Handle("/agent/", http.StripPrefix("/agent", server.Handler(
	func(r *http.Request) (*agent.Agent, error) { return a, nil }, // your auth: pick the Agent for this request
	server.Threads{}, // or your record of whose threads are whose: List, Created, Deleted
)))
```

- **Plain AG-UI endpoint:** For any other AG-UI client (`HttpAgent`, CopilotKit), mount
  `server.AGUI(resolve)` at a path of your choosing. Its runs stop when the client leaves and name
  their thread in the body, so a host that checks ownership by path leaves it out.
- **Variable path prefixes:** To mount under a path with a variable segment such as
  `/agents/{name}/`, strip the literal prefix for each request and read the segment before calling
  the handler: its own router replaces the request's path values, so `r.PathValue("name")` is empty
  inside `resolve`. Pick the `Agent` in your outer handler, or put the value in the request's
  context.
- **Multi-user hosts:** The host owns the harness processes, credentials, users and auth: `resolve`
  decides which `Agent` serves a request. For several users on one agent, check thread ownership on
  `/threads/{id}` in your middleware, pass `server.Threads` (the caller's list, and recording new
  threads), and use `agent.Options.Open` (each session's own MCP servers and system prompt, with
  `agent.Elicit` answering those servers' questions in the thread). The harness owns the history
  and the thread list (ACP `session/list` and `session/load`); harness-ui stores nothing. See
  [examples/host/README.md](examples/host/README.md) for a complete multi-user host.
- **Serving the demo web bundle:** `web.Handler` serves the embedded build gzipped (`statigz`): big
  files are compressed at build time and sent as they are to browsers that take gzip.

#### React packages

The page side is two React packages, `@harness-ui/react` (the AG-UI client hook) and
`@harness-ui/ui` (the components). They ship TypeScript source for your bundler (Vite, React 19,
Tailwind 4) and take React as a peer, so your app's own React is the one used. They aren't on
npm: depend on both from this repo, pinned to a commit:

```json
"@harness-ui/react": "github:Lakeshore-Labs/harness-ui#<commit>&path:packages/agent-react",
"@harness-ui/ui": "github:Lakeshore-Labs/harness-ui#<commit>&path:packages/ui"
```

```css
@import "@harness-ui/ui/globals.css"; /* Tailwind, the theme and the components' classes */
@source "./**/*.{ts,tsx}";            /* your own components */
```

An app that already has Tailwind and a shadcn theme imports `@harness-ui/ui/components.css` instead.

The thread paints the theme's `--background`. A host that draws it on a surface of its own (glass, a card)
sets `--thread-bg` on any element around it, e.g. `--thread-bg: transparent`, and the thread and its composer's
footer take that instead. The composer's own fill is translucent; over a transparent thread, set `--composer-bg`
the same way (an opaque colour, say) so the messages scrolling under it don't show through.

```tsx
import { AgentChat } from "@harness-ui/ui/components/agent-chat"

<AgentChat url="/agent" />
```

`AgentChat` is the full-page chat, with the thread list beside the thread. For a chat inside your
own layout, use `AgentProvider` with `AgentThread`. Options include `toolkit` (the page's own tools,
which the agent can call), `instructions` (the page's system prompt), `suggestions`, `artifacts`,
and `fetch` (for your auth). `apps/web` uses the packages exactly this way, through their exports
only.

To show artifacts in a place of your own (a window, a tab), compose `<Artifacts onOpen={(target) => ...}>`
around `AgentProvider` (`toolkit={artifacts}`, `interactables`): a card's click calls `onOpen` with
`{ id, messageId }` instead of opening the panel beside the thread, and `<ArtifactPanel id={id} onClose={...} />`
draws that artifact wherever you render it, its close and return buttons calling `onClose` (none without it).
A place with chrome of its own (a window's title bar) composes the parts `ArtifactPanel` is made of instead:
`<ArtifactView id view />` is just the content (the preview or the editable source, no header or card; a web
page shows only the page, with `ArtifactPreviewNavigation`, `ArtifactPreviewBody` and `ArtifactPreviewConsole`
as children to add its toolbar and console back), and `ArtifactViewToggle`, `ArtifactVersions` and `ArtifactCopy`
are its actions. The data is assistant-ui's: `unstable_useInteractableState<ArtifactState>(id)` and
`unstable_useInteractableVersions(id, "artifact")`.

```tsx
function ArtifactWindow({ id }: { id: string }) {
  const [view, setView] = useState<ArtifactViewMode>("preview")
  const [state] = unstable_useInteractableState<ArtifactState>(id)
  return (
    <Window
      title={state?.title}
      actions={<><ArtifactViewToggle view={view} onViewChange={setView} /><ArtifactVersions id={id} /><ArtifactCopy id={id} /></>}
    >
      <ArtifactView id={id} view={view} />
    </Window>
  )
}
```

`<PanelTabs items={[{ id, label, content }]} value onValueChange onClose? />` draws such things as tabs in the
side panel's look (shadcn's Tabs): the host keeps which tabs exist, their order, their labels and what closing
does (`examples/host/page/main.tsx` keeps artifacts in the order they were opened).

The composer's status row is `AgentThread`'s `components.ComposerExtra` slot, by default `ComposerStatus`.
It splits the agent's config options as Zed's agent panel does, by ACP category: a `ConfigOptionPicker`
each for the model, `thought_level` (effort) and mode selects, and a `ConfigOptionSwitch` for a `speed`
boolean. Every other option is in one `AgentOptionsMenu`, with a submenu per select and a toggle per
boolean, next to `ContextUsage`. The pickers never truncate: in a composer too narrow for them to sit on one
line, the toolbar is one line instead (attach, the menu, voice, send), and the menu holds every option and the
context. That arrangement is also exported alone as `ComposerStatusCompact`, for a sidebar at any width. Each
part is exported from `@harness-ui/ui`, so a slot of your own picks what it shows and where, from `useAgentState()`.
`ContextUsage` is a ring filled to the share of the context window used, opening onto `ContextDetails` (the counts
and the cost); `<ContextUsage always />` draws it empty before the harness has reported any usage:

```tsx
import { useAgentState } from "@harness-ui/react"
import { AgentThread, ConfigOptionPicker, ContextUsage } from "@harness-ui/ui"

function ModelAndContext() {
  const model = useAgentState()?.configOptions?.find((o) => o.category === "model" && o.type === "select")
  return (
    <div className="flex min-w-0 flex-1 items-center justify-end gap-1">
      {model?.type === "select" ? <ConfigOptionPicker option={model} /> : null}
      <ContextUsage />
    </div>
  )
}

<AgentThread components={{ ComposerExtra: ModelAndContext }} />
```

#### MCP Apps & iframe page tools

MCP apps (`mcpApps`) run as the ext-apps SDK's basic-host runs them: each view in the SDK's
`AppBridge`, in a frame of a sandbox proxy page on an origin other than the page's, which the host
serves with each view's CSP as an HTTP header (MCP Apps requires both). The Go package `sandbox`
serves basic-host's page on any origin other than the page's, and `mcpAppsSandboxUrl` is its address.
The CLI and `examples/host` mount it on their own server for requests to `sandbox.<their host>`,
which the demo page derives (`sandbox.localhost` for an IP address; Vite's dev server gives the
agent's). It runs only in pages of the origins you give it,
`sandbox.Handler("https://app.example.com")` (none: `http://localhost` and `127.0.0.1`). A host may start
with `*.` (`"https://*.apps.example.com"`): every subdomain of the rest, as CSP's frame-ancestors matches it. The UI
loads it from `mcpAppsSandboxUrl` as given; for an origin per thread, server or app, pass a function
of the view that returns its URL. A view's own tools (MCP Apps, "App-Provided Tools") are the agent's while
it is shown.

A view's requests to its server go to the thread's route, `POST /threads/{id}/mcp-apps`, unless the
host has its own MCP client for that server: `mcpAppsClient={({ serverId, threadId }) => client}`
(a connected `Client` of `@modelcontextprotocol/client`, or a promise of one; undefined keeps that
server on the route). It is asked once per server in a thread, and the host closes it. The view's
HTML is read through it (`resources/read`, its `_meta.ui` else the resource's in `resources/list`),
and the bridge is the SDK's `new AppBridge(client, …)`, which forwards the view's `tools/call`,
`resources/*` and `prompts/list` itself. The SDK doesn't apply MCP Apps' visibility rule, so a tool
whose `_meta.ui.visibility` leaves out `"app"` is refused in the page, as the route refuses it. To
draw a view outside a message, from an `mcp-apps` activity, pass its data and a client to
`McpAppView`: `<McpAppView app={activity.content} input={args} toolName="get-time"
client={client} sandboxUrl={sandboxUrl} />`. It is inline only and needs no `AgentProvider`; its
reports and its own tools go to no agent.

A page of your own in a frame can join the page tools the same way. In the frame,
`offerPageTools(app)` (`@harness-ui/ui/page/app`) registers them on its ext-apps `App` before
`app.connect()`. A host that holds the SDK's `AppBridge` for each frame spreads
`useAppBridgeTools([{ bridge, iframe }, ...])` (`@harness-ui/ui/components/app-bridge-tools`) into
`AgentProvider`'s `toolkit`. As in Playwright's snapshot, each such frame is then part of the page:
`browser_snapshot` has its snapshot under its iframe, with refs `f<N>e<M>`, and the same page tools
act in it by those refs, so there is one set of tools however many frames there are. A frame's own
app tools stay `app_<name>`. Whoever holds the bridges calls the hook once for them, and on a page with
several chats its toolkit goes to each `AgentProvider`. A bridge has one host, so a second call on the
same bridge fails: the SDK allows one handler per notification. These two exports need the optional peers
`@modelcontextprotocol/ext-apps` and `@modelcontextprotocol/client` (which ext-apps requires);
the others don't.

#### Voice

Optional voice input and playback (`@harness-ui/voice` and `@harness-ui/voice-elevenlabs`) support
both dictation/TTS through the chat's own model and ElevenLabs' hosted voice agent (`?voice=agent`).
See [packages/voice/README.md](packages/voice/README.md).

## Work on it

Requirements: Go 1.26, Node 20.19+ (Node 22.18+ for `TestClientReplay`), pnpm 11. `examples/host`
embeds pi-durable-go: until it is public, building it needs `GOPRIVATE=github.com/Lakeshore-Labs`
and git access to it.

```sh
pnpm install
go run ./cmd/harness-ui -cwd dev/workspace -- dev/node_modules/.bin/claude-agent-acp
pnpm --filter web dev                                 # the UI with hot reload; proxies /agent to :8100
```

Open the address Vite prints: the full-page chat. `?layout=sidebar` and `?layout=modal` show
the same chat as a sidebar and as a modal in a page of your own.

```sh
make test                                             # Go tests, typecheck, lint, package tests, and browser checks
```

### Layout

```text
agent/            public: agent.New, Options, the sessions and runs of one ACP connection
server/           public: server.Handler, the HTTP routes (AG-UI over SSE)
sandbox/          public: the MCP Apps sandbox proxy page (basic-host's) and its handler
internal/agui/    the ACP <-> AG-UI translation, pure: no I/O, goroutines or locks
cmd/harness-ui/   the CLI
apps/web/         the UI the CLI serves, and the demo (web.go embeds its build)
packages/         agent-react (the AG-UI client hook), ui (the components), voice and voice-elevenlabs (a voice call)
examples/host/    complete multi-user host example (its own Go module; see examples/host/README.md)
traffic/          recorded real traffic (Claude Code, Codex, Pi) and the tools that record it
dev/              the ACP adapters and MCP servers used in development and recordings
GO_SPEC.md        how each ACP message maps to AG-UI, and why
```

### Tests

The Go tests replay recorded traffic. `traffic/<scenario>/acp.jsonl` is what a real harness sent,
and `internal/agui/testdata/<scenario>.jsonl` is the AG-UI the bridge must produce from it. To
record a new scenario through the CLI, start a recording, then point the UI at the printed port:

Recordings use the adapter versions pinned in `dev/`, so they can be reproduced:

```sh
npm ci --prefix dev
CWD=dev/workspace traffic/record.sh claude-30-my-case 8100 $PWD/dev/node_modules/.bin/claude-agent-acp
AGENT_URL=http://localhost:9100 pnpm --filter web dev
# then: touch internal/agui/testdata/claude-30-my-case.jsonl && go test ./internal/agui -update
```

Review the new golden file before committing it.

`TestClientReplay` (`go test ./agent`) runs our client, react-ag-ui on assistant-ui, against the
live bridge on each recording's harness side, doing what the recording's page did through the
client's own API (`packages/agent-react/test/client-check.mjs`): message ids stay stable, the live
thread equals the one a new client reopens, and app tool calls run at most once and never while an
interrupt names them. The recorded harness stalls if the client asks ACP for anything the page
didn't, so a recording made before the client changed what it asks must be recorded again.
What react-ag-ui itself gets wrong is listed in `test/known.mjs`, each shown also with a stream
written from AG-UI's spec (`test/spec/`, `pnpm --filter @harness-ui/react test`).

The browser checks (`packages/ui/scripts/*-check.mjs`) drive the demo app in Google Chrome. Each
replays a recording, or a scripted MCP App view, through the real UI, and checks what a person would
see: approvals and their answers, tool lines after Stop or a denial, page and app tools, MCP Apps
in frames and in the composer. `pnpm --filter @harness-ui/ui checks` runs them all and fails on any;
`make test` runs it. They use the pinned `playwright-core` in `packages/ui` and the installed Chrome
(`channel: "chrome"`), so no browser download is needed. Each can also run alone:
`node packages/ui/scripts/stop-check.mjs`.
