<div align="center">

<h1>harness-ui</h1>

<p><strong>A web UI for any coding agent that speaks the Agent Client Protocol.</strong><br>
Claude Code, Codex, Pi, Antigravity or any other ACP agent, from a Go library and React packages.</p>

</div>

![The agent workbench: Claude Code, Codex and Pi answering one shared prompt side by side](docs/images/workbench.jpg)

harness-ui turns an [ACP](https://agentclientprotocol.com) agent into [AG-UI](https://docs.ag-ui.com) over HTTP, and
gives a web page the chat for it: threads, streaming, tool calls, approvals, questions, plans, files changed,
artifacts and generative UI. It follows the two protocols and has no harness-specific code, so any agent that speaks
ACP works.

```text
browser (React, assistant-ui)  ── AG-UI over HTTP ──  harness-ui (Go)  ── ACP over stdio ──  harness
packages/ui, packages/agent-react                       agent, server                           Claude Code, Codex, Pi, ...
```

## Features

- **Every harness, one UI**: Claude Code, Codex, Pi, Antigravity or any other ACP agent, unchanged.
- **The whole turn**: streamed text, tool calls with their output, a running plan, the files a turn changed,
  subagents, and live terminal output.
- **Approvals and questions**: permission cards with the harness's own choices, and the questions it asks.
- **Artifacts and generative UI**: HTML artifacts in a side panel, [MCP Apps](https://github.com/modelcontextprotocol/ext-apps)
  views inline, and tools the page itself offers the agent.
- **Threads**: history, reopen, fork, steer a running turn, stop.
- **Sign-in from the page**: a signed-out harness offers its own login methods.
- **Embeddable**: a Go `http.Handler` and React packages built on [assistant-ui](https://www.assistant-ui.com) and
  [shadcn/ui](https://ui.shadcn.com), so a host adds the chat to its own app.

## Screenshots

**Approvals.** Claude Code asks before it calls one of the page's own tools; the card offers the harness's own choices.

![Claude Code asking to call the page's browser_snapshot tool, with No, Yes and don't ask again, and Yes](docs/images/approve.jpg)

<table>
<tr>
<td width="50%"><strong>Files changed</strong><br><br><img src="docs/images/files.jpg" alt="A turn's changed files, with lines added and removed"></td>
<td width="50%"><strong>Artifacts</strong><br><br><img src="docs/images/artifact.jpg" alt="An HTML artifact open in the side panel beside the chat"></td>
</tr>
</table>

Every picture here is the real UI replaying a recorded session from [`traffic/`](traffic), the same recordings the
tests replay.

## Quick start

Run the UI on a harness. `harness-ui` starts the agent and serves the UI and the agent from one port. Give the
agent's command after `--`; flags go before it.

```sh
make build                                                         # the UI, then bin/harness-ui
bin/harness-ui -cwd ~/my-project -- npx -y @agentclientprotocol/claude-agent-acp
# harness-ui on http://localhost:8100
```

Open the address. The UI is at `/` and the agent's routes are under `/agent`.

| Harness | Command after `--` | Needs |
|---|---|---|
| Claude Code | `npx -y @agentclientprotocol/claude-agent-acp` | Node; your Claude Code login, or `ANTHROPIC_API_KEY` |
| Codex | `npx -y @agentclientprotocol/codex-acp` | Node; your Codex login, or `CODEX_API_KEY` / `OPENAI_API_KEY` with `-auth api-key` |
| Antigravity | `agy acp` | Antigravity CLI (`agy`); sign in once with `agy acp --login` |
| Pi | `npx -y @openma/pi-acp` | Node; Pi's own config and sign-in (`~/.pi/agent`) |

Each harness's tools act on this machine, as you, starting in `-cwd`.

A signed-out harness can be signed in from the page: it offers the harness's own methods (ACP
`authMethods`), such as Codex's ChatGPT device code, Pi's (pi-acp) provider logins, or Claude's
subscription login, which the CLI runs as the harness's own login command.

Any other AG-UI client (CopilotKit, AG-UI's dojo, `HttpAgent`) can use the harness too: point it at
`http://localhost:8100/agent`, or keep the URL it already has with `-addr` and `-agui <path>`.

Over plain HTTP, browsers open at most six connections to one host, and each open chat tab keeps
up to three streaming (its thread's state, a run, a rejoined run). With several tabs on one
`harness-ui`, requests queue behind those streams. Behind HTTPS (HTTP/2, as any deployed host
serves it) there is no such limit.

## Examples

- **[Agent workbench](examples/workbench/README.md)**: Claude Code, Codex, Pi and Antigravity side by side in one
  window, with one shared prompt and a pane per agent (the picture at the top). After installing the adapters and
  signing in, run `make workbench` and open the printed local address.
- **[A multi-user host](examples/host/README.md)**: several people, each with their own threads, files and computer,
  and the desktop with the chat in its sidebar. It depends on Lakeshore Labs modules that are not public.
- **[Memory across sessions](examples/memory/README.md)**: one agent whose sessions are recorded with
  [acp-memory](https://github.com/Lakeshore-Labs/acp-memory), so a later session, of the same harness or another, can
  search what an earlier one was told.
- **[The web app](apps/web)**: the UI `harness-ui` serves, built from the React packages.

## Embed it in your app

The Go side is an `agent.Agent` on a harness's stdio and a `server.Handler` that serves the routes; the page uses
`@harness-ui/react` for the connection and `@harness-ui/ui` for the components. [docs/embedding.md](docs/embedding.md)
covers the Go server, the React packages, MCP Apps and page tools, voice, and the orb.

## CLI flags

| Flag | Default | Meaning |
|---|---|---|
| `-addr` | `:8100` | Listen address |
| `-agui` | `/agent` | Plain AG-UI endpoint path (`POST` a `RunAgentInput`) |
| `-cwd` | `.` | The agent's working directory |
| `-system "<text>"`, `-system-file <path>` | | Instructions added to the harness's own (ACP's session system prompt, append mode). Claude Code and Codex take it; a harness that doesn't advertise it refuses to start |
| `-mcp "name command args..."` | | A stdio MCP server for every session; repeatable |
| `-mcp-serve "name command args..."`, `"name https://..."` | | An MCP server served through the bridge so its tools' own UI shows; repeatable (an HTTP server's bearer token comes from `$MCP_SERVE_TOKEN`) |
| `-app-tools` | `web` | The MCP server name the agent sees the page's own tools under (`""`: none) |
| `-local` | off | Answer the agent's ACP file and terminal requests on this machine (development only) |
| `-auth` | | Sign the agent in with this auth method first (ACP `authenticate`, one the agent advertises), e.g. Codex's `api-key` |

## Development

[docs/development.md](docs/development.md) covers the layout, the tests and how a recording becomes one.

## License

[MIT](LICENSE)
