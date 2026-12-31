# Embedding Harness UI

If your server already has thread routes, [add the React component](#react-packages).
Otherwise start the coding agent once and mount its handler on your existing server.
The agent supplies the model and conversation history. Your app chooses the project,
who may use the agent and which threads and tools each user can access.

## Go server

This Unix example uses the [Codex ACP adapter](https://github.com/agentclientprotocol/codex-acp).
Put the adapter on the server's path and configure its sign-in. If you installed
the adapter without its bundled CLI, set `CODEX_PATH` to the Codex executable.
Other ACP agents use their own commands and environments.

Call `Mount` once at startup with a mux behind your app's authentication,
`agent.Options{Cwd: dir}` for an absolute project directory, and the
[thread policy](#private-threads) for callers sharing this agent.

```go
package chat

import (
	"context"
	"net/http"
	"os/exec"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/server"
)

func Mount(ctx context.Context, mux *http.ServeMux, opts agent.Options, threads server.Threads) (*agent.Process, error) {
	cmd := exec.Command("codex-acp")
	cmd.Dir = opts.Cwd
	p, err := agent.Start(ctx, cmd, opts)
	if err != nil {
		return nil, err
	}

	resolve := func(*http.Request) (*agent.Agent, error) { return p.Agent, nil }
	chat := server.Handler(resolve, threads)
	mux.Handle("/agent/", http.StripPrefix("/agent", chat))
	return p, nil
}
```

Keep the returned process until shutdown. Call `p.Close()` even if `p.Agent.Done()`
has closed. `agent.Start` connects stdio and uses `ctx` for the handshake. `Close`
stops the process group and reaps the command. For an existing ACP transport
such as Pi Durable, use `agent.New` instead.

`cmd.Dir` sets the process working directory. `Options.Cwd` sets the project the
agent sees when it opens a session. Neither restricts filesystem access.

## React packages

Use `AgentChat` in a container with a height. Its URL is the public mount of the
Go handler. With `<base href="/preview/">` this example reaches `/preview/agent`
from any page. Without a base element, supply the actual mount URL.

The Go example assumes the proxy has stripped `/preview`. If the Go mux receives
the full path, use `mux.Handle("/preview/agent/", http.StripPrefix("/preview/agent", chat))`.

```tsx
import { AgentChat } from "@harness-ui/ui"

export default function Chat() {
  const url = new URL("agent", document.baseURI).href
  return <div className="h-dvh"><AgentChat url={url} /></div>
}
```

For an existing Tailwind and shadcn theme, import `@harness-ui/ui/components.css`
in the app stylesheet. For a standalone page, import `@harness-ui/ui/globals.css`
instead. See [new project setup](#new-project-setup) if the packages are missing.

## Private threads

Use `server.Threads{}` only when all callers may see and use every thread on
the resolved agent. For private conversations on a shared agent, derive the
caller from the authenticated request context and supply all four callbacks.

| Callback | What the app does |
| --- | --- |
| `Created` | Record the new or forked thread ID with its owner. Return an error if this fails. |
| `List` | Return the caller's threads. If you store only IDs, use `p.Agent.ThreadsByID(ctx, ids)`. |
| `Allow` | Check access on every thread route, including requests with a known ID. |
| `Deleted` | Remove the ownership record after the agent deletes the thread. |

The separate `server.AGUI(resolve)` endpoint takes the session from the request
body and bypasses these callbacks. Leave it unmounted when relying on them.
A shared process also shares its sign-in. For distinct agent accounts, have
`resolve` return the appropriate agent for the authenticated user.
See the [multi-user example](../examples/host/README.md).

## Give the agent tools

Use `agent.Options.MCPServers` for common server definitions. For caller-specific tools,
set `opts.Open` before startup. When a thread opens or reloads, get the verified
caller from `ctx`. The session ID is empty for a new thread. Open fresh clients
and return them in `agent.Session.Servers`. Harness UI closes them with the session.

For example, if `connect(ctx)` opens the caller's project MCP client with
`github.com/modelcontextprotocol/go-sdk/mcp`, supply this callback.

```go
opts.Open = func(ctx context.Context, _ string) (agent.Session, error) {
	project, err := connect(ctx)
	if err != nil {
		return agent.Session{}, err
	}
	return agent.Session{Servers: map[string]*mcp.ClientSession{"project": project}}, nil
}
```

Check `p.Agent.Initialized().AgentCapabilities.McpCapabilities.Acp` before
relying on these clients. If the adapter lacks MCP over ACP support, Harness
UI closes them unused. Codex's `/mcp` lists connected servers and tool counts.

For browser tools, pair `opts.AppTools` with the React `toolkit`. Harness UI
carries tool results and approvals back to the agent.

## Other mounts

For a variable prefix such as `/agents/{name}/`, strip the literal prefix before
dispatch. The handler's router replaces the outer path values, so select the
agent first or pass the value in the request context. The demo's `web.Handler`
serves the embedded assets gzipped using `statigz`.

## New project setup

The two packages ship TypeScript source for a bundler such as Vite and use
React 19 and Tailwind 4. Include `vite/client` in TypeScript's `types` for CSS
imports when using Vite. Pin both React packages to the same commit. Add MCPbox
directly using the revision in [the UI package's devDependencies](../packages/ui/package.json).
This keeps private Git dependencies at the top level, as
[pnpm requires](https://pnpm.io/blog/releases/10.26#blockexoticsubdeps).

```json
{
  "dependencies": {
    "@harness-ui/react": "github:Lakeshore-Labs/harness-ui#<commit>&path:packages/agent-react",
    "@harness-ui/ui": "github:Lakeshore-Labs/harness-ui#<commit>&path:packages/ui",
    "@lakeshore-labs/mcpbox": "git+https://github.com/Lakeshore-Labs/mcpbox.git#<mcpbox-commit>"
  }
}
```

```css
@import "@harness-ui/ui/globals.css"; /* Tailwind, the theme and the components' classes */
@source "./**/*.{ts,tsx}";            /* your own components */
```

## Custom layouts

The thread paints the theme's `--background`. A host that draws it on a surface of its own (glass, a card)
sets `--thread-bg` on any element around it, e.g. `--thread-bg: transparent`, and the thread and its composer's
footer take that instead. The composer's own fill is translucent; over a transparent thread, set `--composer-bg`
the same way (an opaque colour, say) so the messages scrolling under it don't show through.

`AgentChat` is the full-page chat, with the thread list beside the thread. For a chat inside your
own layout, use `AgentProvider` with `AgentThread` from `@harness-ui/ui`. To build
your own UI use `useAgentRuntime` from `@harness-ui/react`. Provider options
include `toolkit` (the page's tools), `instructions` (the page's system prompt), `suggestions`,
`interactables` and `fetch` (for your auth). Use `<AgentChat url={url} artifacts />` for the built-in artifact panel.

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
`ConfigOptionPicker`, `ConfigOptionSwitch` and `AgentOptionsMenu` each take an `onChange(id, value)`, called with a
choice the person makes in it after it is set: a host's way to remember one, such as the model for its next new chat.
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

## MCP Apps & iframe page tools

[MCPbox](https://github.com/Lakeshore-Labs/mcpbox) supplies the shared view host and sandbox.
The existing `sandbox.Handler` import still works. New hosts can import
`github.com/Lakeshore-Labs/mcpbox/sandbox` directly.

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
of the view that returns its URL.

For a chat view that advertises tools, Harness UI uses MCPbox's `watchAppTools` to follow
[app-provided tools](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx#app-provided-tools)
while the view is open. A chat and a page frame can both offer `move`. Each gets its own
`app_<uuid>` alias, following [MCPJam's per-app aliases](https://github.com/MCPJam/inspector/blob/main/widget-react/src/app-tools-registry.ts#L158-L190)
and [VS Code's registration IDs](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/chat/browser/agentSessions/agentHost/agentHostMcpAppToolsService.ts#L240-L277).
Use the name from the current tool list. It stays stable through relists until the tool is
withdrawn or the view closes. A new registration gets a new name. The title stays readable.
Harness UI calls the SDK's `AppBridge.callTool` with the original name, the view's signal and
a 45-second timeout. Output is marked untrusted. The alias format and timeout are host conventions.
If a tool disappears during a run, `AgentProvider` uses [assistant-ui's disabled frontend
tools](https://github.com/assistant-ui/assistant-ui/blob/main/packages/assistant-stream/src/core/tool/toolResultStream.ts#L110-L121)
to answer late calls with an error. Only aliases from the latest AG-UI request need this fallback.
It holds no bridge or handler and is absent from the next tool list.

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
act in it by those refs, so there is one set of tools however many frames there are. The hook watches
each frame's other tools and assigns the same kind of aliases as the chat. Whoever holds the
bridges calls the hook once and shares its toolkit with every `AgentProvider` on the page.
A bridge has one host, so a second call on the
same bridge fails: the SDK allows one handler per notification. These two exports need the optional peers
`@modelcontextprotocol/ext-apps` and `@modelcontextprotocol/client` (which ext-apps requires);
the others don't.

## Voice

Optional voice input and playback (`@harness-ui/voice` and `@harness-ui/voice-elevenlabs`) support
both dictation/TTS through the chat's own model and ElevenLabs' hosted voice agent (`?voice=agent`).
See [packages/voice/README.md](../packages/voice/README.md).

## Orb

`@harness-ui/orb` draws the chat as an orb instead of a thread: the prompt under it, the conversation above it, short
answers as captions, and the approvals and questions harness-ui's thread shows. It is drawn inside `AgentProvider`,
in a positioned box the host gives it, with `@harness-ui/orb/orb.css` after harness-ui's stylesheet.

```tsx
import { Orb, Swarm } from "@harness-ui/orb"

<Orb name="Assistant" form={Swarm} docked={windowOpen} />
```

The host decides its shape (`form`: `Glass`, the default, `Swarm`, `Ripple`, `Rings`, `Solids`, `Stars`, `Threads`,
or any component taking `FormProps`), whether it is `docked` in a corner, where its menu is drawn (`container`), what
the menu offers (`options`, else the agent's own; `children` for the host's own rows), the call (`voice`, else none),
and the apps offered before a conversation (`apps`).

Docked, the conversation is resized from its corner away from the orb, by dragging or with the arrow keys; its size is
kept in the browser, and a double-click goes back to the usual one. "Chats" lists the person's conversations. Hidden, the
conversation's button says what the agent is doing, or that it waits for the person.
