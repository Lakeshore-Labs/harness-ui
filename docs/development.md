# Working on harness-ui

Requirements: Go 1.26, Node 20.19+ (Node 22.18+ for `TestClientReplay`), pnpm 11. `examples/host`
depends on Lakeshore Labs modules that are not public (pi-durable-go, databox), so it builds only with
`GOPRIVATE=github.com/Lakeshore-Labs` and git access to them.

```sh
pnpm install
go run ./cmd/harness-ui -cwd dev/workspace -- dev/node_modules/.bin/claude-agent-acp
pnpm --filter web dev                                 # the UI with hot reload; proxies /agent to :8100
```

Open the address Vite prints: the full-page chat. `?layout=sidebar`, `?layout=modal` and `?layout=orb` show
the same chat as a sidebar, as a modal and as the orb (`@harness-ui/orb`) in a page of your own. `?layout=orbs`
shows two chats on the page, each its own `AgentProvider` and its own orb, in its own corner;
`?url2=` points the second at another harness.

Before running `go test ./...` or `make test` in a fresh checkout, install the workspace packages
for `TestClientReplay` (`pnpm install` above) and the separate dependencies in `traffic/` for `TestReplay`.

```sh
npm ci --prefix traffic
make test                                             # Go tests, typecheck, lint, package tests, and browser checks
```

## Layout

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

## Tests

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
