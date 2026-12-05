There is no codebase to copy wholesale. Four are worth copying the architecture of, and the best by code size and fit is `grigory51/brigade` (Go, MIT). None of the code I opened meets the "browser tool result returns inside the same turn" bullet. [O] = observed in code, [I] = inferred.

All repos were read as shallow clones at the SHAs shown, in a scratch directory that no longer exists. Nothing in your repo was touched. I did not run any of them.

## A. Ranked shortlist

Bullets: (1) web UI over HTTP+SSE/WS, (2) several harnesses over ACP or one interface, (3) server tools as MCP, per-user, (4) mid-turn ask that blocks the turn, (5) browser-offered tools returned in-turn, (6) message during a turn and stop, (7) persist, resume, reconnect replay.

**1. grigory51/brigade** — Go, MIT, created 2026-06-27, 4 stars, a single squashed commit (`673f6d88a4`)
- (1) yes. [O] `POST /api/ag-ui/run` streams SSE.
- (2) partial. [O] Claude Code and Codex only, over ACP via acp-go-sdk. The ACP-to-AG-UI mapping is in `acp/translate.go`.
- (3) yes. [O] Per-user MCP servers, secrets held in a server-side vault, MCP servers toggled in a running session (README). The built-in MCP server is announced to the agent in `session/new`.
- (4) yes, permission only. [O] `acp/callbacks.go` `RequestPermission` blocks on a resolver, and the browser answers with `POST /api/ag-ui/permission`. I found no elicitation handling.
- (5) no. [O] The built-in "frontend tools" only render cards for the browser and return nothing. The doc comment in `acp/doc.go` says a frontend sends a registry that is forwarded in `_meta`. I found no code that does that, so the comment looks stale.
- (6) partial. [O] `Client.prompt` takes `promptMu`, so a second message waits for the running turn. There is no steering. Stop is a separate `session/cancel`, and the turn context is detached from the browser connection.
- (7) yes. [O] The run handler replays history on connect and a reconnect re-binds to a live turn. Sessions persist in SQLite and survive a restart (README). Docker-isolated sessions are supported (README).
- Lacks: other harnesses, steering, elicitation, in-turn browser tools. It is young and thinly tested. Comments are in Russian.
- Files (blob URLs on `673f6d88a4`):
  - [`backend/internal/transport/agui/run.go`](https://github.com/grigory51/brigade/blob/673f6d88a4/backend/internal/transport/agui/run.go)
  - [`backend/internal/transport/agui/agui.go`](https://github.com/grigory51/brigade/blob/673f6d88a4/backend/internal/transport/agui/agui.go)
  - [`backend/internal/acp/client.go`](https://github.com/grigory51/brigade/blob/673f6d88a4/backend/internal/acp/client.go)
  - [`backend/internal/acp/callbacks.go`](https://github.com/grigory51/brigade/blob/673f6d88a4/backend/internal/acp/callbacks.go)
  - [`backend/internal/session/registry.go`](https://github.com/grigory51/brigade/blob/673f6d88a4/backend/internal/session/registry.go)
  - [`proto/brigade/v1/acp.proto`](https://github.com/grigory51/brigade/blob/673f6d88a4/proto/brigade/v1/acp.proto)

**2. OrchestratorInc/agent-orchestrator ("AO")** — Go backend, Apache-2.0, about 15k stars (`b5f10dd60e`)
- (1) yes. [O] chi HTTP with an SSE `/events` stream.
- (2) yes, strongest here. [O] A `ChatDriver` port with ACP drivers for about 25 harnesses (Claude, Codex, Gemini, OpenCode, Goose, Cursor, and others).
- (3) partial. [O] `ChatStartConfig.MCPServers` ("client-supplied tool servers") are announced in ACP `session/new`. The daemon also has its own MCP server. Per-user permissions: no. [I] It is a single-owner daemon with a shared password and paired devices.
- (4) yes. [O] ACP `RequestPermission` and `UnstableCreateElicitation` park on a durable approval flow. `ChatConversation.ResolveRequest` is a typed action.
- (5) no.
- (6) yes, steer and stop. [O] `ChatSteerer.Steer` delivers guidance into a running turn and `Interrupt` stops it. Steer is capability-gated.
- (7) yes. [O] `ChatDriver.Resume` and `Reconnect`, and the `/events` stream replays from a durable change log using an `X-AO-Event-After` header.
- Lacks: multi-user, a browser-first design (desktop plus mobile bridge), in-turn browser tools. Its internals are large.
- Files (blob URLs on `b5f10dd60e`):
  - [`backend/internal/ports/chat.go`](https://github.com/OrchestratorInc/agent-orchestrator/blob/b5f10dd60e/backend/internal/ports/chat.go) (`ChatDriver`, `ChatConversation`, `ChatEvent`)
  - [`backend/internal/ports/chat_steer.go`](https://github.com/OrchestratorInc/agent-orchestrator/blob/b5f10dd60e/backend/internal/ports/chat_steer.go)
  - [`backend/internal/adapters/chatdriver/acp/client.go`](https://github.com/OrchestratorInc/agent-orchestrator/blob/b5f10dd60e/backend/internal/adapters/chatdriver/acp/client.go)
  - [`backend/internal/adapters/chatdriver/acp/driver.go`](https://github.com/OrchestratorInc/agent-orchestrator/blob/b5f10dd60e/backend/internal/adapters/chatdriver/acp/driver.go)
  - [`backend/internal/httpd/events.go`](https://github.com/OrchestratorInc/agent-orchestrator/blob/b5f10dd60e/backend/internal/httpd/events.go)

**3. kdlbs/kandev** — Go backend plus Next.js web, AGPL-3.0, about 1.1k stars (`5e4c1d3a55`)
- (1) yes. [O] A WebSocket with a `request`/`response`/`notification`/`error` envelope.
- (2) yes. [O] An `AgentAdapter` interface with an ACP transport and about 30 agent definitions, plus a Codex app-server transport.
- (3) yes. [O] It injects its own MCP server, and `NewSession` and `LoadSession` take `mcpServers`.
- (4) yes. [O] ACP permissions go to the browser as a pending request and come back as `permission.respond`. A blocking `ask_user_question_kandev` MCP tool is the in-turn ask.
- (5) not observed.
- (6) yes. [O] `agent.prompt`, `agent.cancel` and `message.queue.add` / `message.queue.cancel` / `message.queue.drain` actions.
- (7) yes. [I] There is a DB, `LoadSession` resume and a WebSocket subscribe. I did not read the replay code.
- Multi-user: yes. [O] An auth package with invites, SSO and org-scoped authorization.
- Lacks: it is a kanban/dev-environment product, so it is large and task-centric rather than chat-centric. AGPL is a licence problem if you want to copy code.
- Files (blob URLs on `5e4c1d3a55`):
  - [`apps/backend/internal/agentctl/server/adapter/adapter.go`](https://github.com/kdlbs/kandev/blob/5e4c1d3a55/apps/backend/internal/agentctl/server/adapter/adapter.go)
  - [`apps/backend/internal/agentctl/server/acp/client.go`](https://github.com/kdlbs/kandev/blob/5e4c1d3a55/apps/backend/internal/agentctl/server/acp/client.go)
  - [`apps/backend/pkg/websocket/message.go`](https://github.com/kdlbs/kandev/blob/5e4c1d3a55/apps/backend/pkg/websocket/message.go)
  - [`apps/backend/pkg/websocket/actions.go`](https://github.com/kdlbs/kandev/blob/5e4c1d3a55/apps/backend/pkg/websocket/actions.go)
  - [`apps/backend/internal/mcp/handlers/handlers.go`](https://github.com/kdlbs/kandev/blob/5e4c1d3a55/apps/backend/internal/mcp/handlers/handlers.go)

**4. spacering-net/codeg** — Rust (Tauri plus axum), Apache-2.0, about 4.5k stars (`a7427c4e66`)
- (1) yes. [O] About 795 routes, with `POST /acp_prompt` and `/acp_cancel`, plus an event WebSocket.
- (2) yes. [O] ACP, 20+ agents.
- (3) yes. [O] A `codeg-mcp` binary and `host_tools_policy.rs`.
- (4) yes. [O] `acp_respond_permission`, `acp_answer_question`, `acp_answer_plan_approval`.
- (5) no. [O] `acp/browser_tools.rs` says that in server mode there is no tab the process can reach, and the tool group is not advertised.
- (6) cancel yes, mid-turn send not checked.
- (7) yes, best protocol here. [O] `ws_attach.rs` has `ClientMsg::Attach{connection_id, since_seq}` and `ServerMsg::Snapshot`, `Replay` and `Event`.
- Lacks: multi-user (one access token), and it is a different language.
- Files (blob URLs on `a7427c4e66`):
  - [`src-tauri/src/web/ws_attach.rs`](https://github.com/spacering-net/codeg/blob/a7427c4e66/src-tauri/src/web/ws_attach.rs)
  - [`src-tauri/src/acp/connection.rs`](https://github.com/spacering-net/codeg/blob/a7427c4e66/src-tauri/src/acp/connection.rs)
  - [`src-tauri/src/acp/question.rs`](https://github.com/spacering-net/codeg/blob/a7427c4e66/src-tauri/src/acp/question.rs)
  - [`src-tauri/src/web/router.rs`](https://github.com/spacering-net/codeg/blob/a7427c4e66/src-tauri/src/web/router.rs)

**Honorable mention: jaegertracing/jaeger** (Go, Apache-2.0, `2c676e786d`), the `jaegerai` package
- It is a small, production ACP-client-in-Go reference for the translation layer and the turn-scoped MCP URL. [O] `endpoint_chat.go` takes an AG-UI `RunAgentInput` by POST, calls `acp.NewClientSideConnection`, `Initialize`, `NewSession{McpServers}` and `Prompt`, and streams AG-UI SSE back. The MCP URL and headers are minted per turn.
- It is stateless: one POST is one turn is one new ACP session. There is no persistence, no queue and no resume.
- It auto-approves permissions. [O] Its comment says AG-UI has no permission event.
- Browser tools are fire-and-forget, as the next part shows.
- Files: [`endpoint_chat.go`](https://github.com/jaegertracing/jaeger/blob/2c676e786d/cmd/jaeger/internal/extension/jaegerquery/internal/jaegerai/endpoint_chat.go), [`mcp_ui_tools.go`](https://github.com/jaegertracing/jaeger/blob/2c676e786d/cmd/jaeger/internal/extension/jaegerquery/internal/jaegerai/mcp_ui_tools.go), [`agui_run.go`](https://github.com/jaegertracing/jaeger/blob/2c676e786d/cmd/jaeger/internal/extension/jaegerquery/internal/jaegerai/agui_run.go).

### Candidates that fail the shape

**1. coder/agentapi** (Go, MIT)
- [O] It drives one agent per process by terminal scraping, with `/status`, `/messages`, `/message` and an SSE `/events` route in `lib/httpapi/server.go`. There is no ACP server and no permission or tool channel.
- coder/coder uses acp-go-sdk as an ACP client in `agent/x/agentacp`. [O] Its `client.go` rejects `fs/read_text_file` and `terminal/create` as unsupported, and the session API is `/api/v0/acp/sessions` with `messages`, `interrupt` and `stream`.
- [O] Its `RequestPermission` auto-selects an allow option, and `coderd/x/chatd/acp.go` drives it with `acp_spawn_agent`-style agent tools. It is a parent agent driving sub-agents, not a user chat.

**2. goose** (Rust, Apache-2.0)
- [O] The `goosed` REST server is gone. `goose serve` now exposes ACP over WebSocket and streamable HTTP at `/acp`, via `agent-client-protocol-http`. The desktop UI is an ACP client (`ui/desktop/src/acp/*`).
- ACP form elicitation exists in `crates/goose/src/acp/server/elicitation.rs`.
- It hosts only goose, with a single secret key. It has no browser-offered tools.

**3. opencode** (TypeScript, MIT)
- [O] A rich HTTP API: `session.prompt` with `delivery: "steer" | "queue"`, `session.interrupt`, `session.permission.reply`, `session.form.*` (elicitation), and an SSE event feed (`packages/protocol/src/groups/session.ts`, `schema/src/session-inbox.ts`).
- It hosts only its own harness.
- No per-turn browser-supplied tool channel. `plugin-browser` is a server-side plugin.

**4. slopus/happy** (TypeScript, MIT)
- [O] The server is a Socket.IO relay for end-to-end-encrypted content, and agents run on the user's machine through the CLI (`docs/realtime-sync-and-rpc.md`).
- The server does not host harnesses. Mobvibe has the same shape (agents run on the user's machine through a CLI, per its README).

**5. OpenHands** (Python, MIT; the server is in `OpenHands/software-agent-sdk`, and the `OpenHands/OpenHands` repo is now frontend only)
- [O] `ACPAgent` is an ACP client inside OpenHands' own conversation model. Its `request_permission` auto-approves and `create_elicitation` always declines.
- It fails the mid-turn ask bullet.

**6. Zed's ACP client** (`crates/acp_thread/src/acp_thread.rs`, brief)
- [O] `handle_session_update` merges chunks into `AgentThreadEntry` values: `UserMessage`, `AssistantMessage`, `ToolCall`, `Elicitation`.
- A `ToolCallStatus` enum (`Pending`, `WaitingForConfirmation`, `InProgress`, `Completed`, `Failed`, `Rejected`, `Canceled`, and others) tracks tool progress. It is a good UI-state model to borrow.

**7. Web-based ACP clients in the ACP docs** (`docs/get-started/clients.mdx`)
- Listed as web or server-hosted: Codeg, AionUi, Open Walnut, Casper, Panda, ACP UI, Remote Agent Server, AgentConnect, Chips, tlbx, acp-to-agui, AHP-ACP Gateway, Ghosty Teams (hosting not checked).
- I read `namanrajpal/acp-to-agui` (Python, MIT, 23 stars). [O] It is a reference bridge from ACP to AG-UI SSE. Permission requests await an `asyncio.Future` that a REST endpoint resolves, and it has no browser-supplied tools.
- I only skimmed READMEs for AionUi, Open Walnut, AgentConnect and Remote Agent Server.

**8. Pluggable harness interface in LibreChat or open-webui:** I did not open either; from memory (unverified) neither has one.

**9. Other Go repos found by searching `acp.NewClientSideConnection`:** I did not read these beyond the file path and repo description; they are single-user daemons or orchestrators.
- zasper (Jupyter IDE)
- dagu (workflow engine)
- openrun (app deployment platform)
- agentre
- agentloops
- ThreadNote
- roborev
- osmedeus

## B. Architecture of the top one (brigade)

It is one Go backend with an embedded React UI. The browser runs `@ag-ui/client`. [O] where observed, [I] where noted.

1. The browser sends `POST /api/ag-ui/run` with `RunAgentInput` and gets an SSE response. The handler authenticates the caller with a token verifier. Everything else goes through ConnectRPC services in `transport/connect` (session, ACP, MCP, memory and others).
2. The run emits `RUN_STARTED` first. It then binds the session's ACP client to the stream, which replays stored history, or re-attaches to a turn that is still live. An empty-text run is a replay-only run, with no prompt sent.
3. `session.Registry` (2.7k lines) keeps one `acp.Client` per live session, keyed by session id and user id. It starts an agent adapter subprocess (`claude-agent-acp` or `codex-acp`) on the host or in a per-session Docker container, and speaks ACP through acp-go-sdk's `ClientSideConnection`.
4. `Client.prompt` serializes turns with `promptMu`. The turn's context is detached from the HTTP request, so a closed browser does not send `session/cancel`. Stop calls `AcpService.Cancel`.
5. `acp/translate.go` maps `session/update` into AG-UI events: text, tool call start/args/end/result, and custom events.
6. A permission ask works like this. The agent sends `session/request_permission`, and `Client.RequestPermission` builds an `agui.PermissionRequest`. It emits that on the SSE stream and blocks on a `PermissionStore` future. The browser answers with `POST /api/ag-ui/permission`, the future resolves, and the selected option is returned to the agent. The turn waits for the answer. Auto-approve and "trusted brigade frontend tool" cases skip the prompt.
7. Per-user tools are MCP servers configured per user, with secrets held server-side. They are selected at session creation and announced to the agent in `session/new`. Tool calls then go agent to MCP server, so the browser is not on that path.
8. A "client tool" such as the in-app browser works the same way. It is an MCP tool on the server that calls `Registry.BrowserInteract`, either in-process or via the Docker runtime. The browser is not the executor.
9. State lives in SQLite (`store/`: sessions, messages, migrations), with chat history in `session_messages` and an archive to git. [I] Reconnect replay comes from stored events plus the live sink, which I did not trace to the end.

## C. Item 8: AG-UI and CopilotKit frontend tools

The run ends. A new run starts with the tool result inside `messages`. The result is not returned inside the same run. [O]

- `ag-ui-protocol/ag-ui` at `ab01f98214`, `sdks/typescript/packages/client/src/agent/agent.ts`: `runAgent()` returns a promise only after the event pipeline completes (`await lastValueFrom(pipeline(...))`) and then returns `{ result, newMessages }`. There is no hook to inject a tool result into a run that is still open.
- CopilotKit at `0083b45473`, `packages/core/src/core/run-handler.ts`:
  - `agent.runAgent(agentRunInput, agentSubscriber)` completes, then `processAgentResult(...)` is called (about line 994).
  - It runs the frontend tool handlers after the run has finished. It adds the results as `{ role: "tool", ... }` messages with `agent.addMessage`, sets `needsFollowUp`, and calls `this.runAgent({ agent, ... })` again (about lines 1350-1410).
  - A depth limit, `MAX_FOLLOW_UP_DEPTH`, stops runaway chains.
- Newer AG-UI also has `RUN_FINISHED` with `outcome: { type: "interrupt", interrupts }` and `RunAgentInput.resume` (`event-factories.ts`, `docs/concepts/interrupts.mdx`). This is still end-then-new-run, with an explicit resume entry instead of just a tool message.
- Jaeger shows the same limit from the server side. [O] `emitUIToolCall` sends `TOOL_CALL_*` to the browser and returns a canned "dispatched to the browser" MCP result at once. The agent never receives the browser's result.
- The only in-turn route I found is a draft ACP RFD, `docs/rfds/mcp-over-acp.mdx` in the ACP repo. It lets an ACP client supply tools over the existing ACP connection, so results return inside the turn. It is a draft and targets MCP 2026-07-28. I did not check whether any agent implements it.

## D. Verdict

- **Copy wholesale:** none. No codebase covers all the bullets, and none has in-turn browser tools.
- **Copy the architecture:** yes, in pieces.
  - Take brigade for the server shape. It is Go, multi-user, ACP, AG-UI SSE, blocking permission futures, per-user MCP and replay, and it is small enough to read in a day.
  - Take AO's `ChatDriver`, `ChatConversation` and `ChatSteerer` ports for a pluggable-harness interface, and its durable event replay.
  - Take codeg's `attach(since_seq)` with snapshot/replay frames if you want a stricter reconnect protocol.
  - Take kandev for a multi-user Go design with WebSocket actions, queue and org authorization, if its AGPL licence is acceptable.
- **You still have to design:**
  - Browser-offered tools returned inside the turn. The usual way is an MCP tool on your server that parks on a per-turn future the browser resolves.
  - Per-user permission enforcement at the MCP boundary. Brigade scopes by user id and AO is single-owner. kandev has authorization scopes but I did not trace them to tool calls.

**Not verified:**
- I ran none of these.
- I did not trace brigade's reconnect replay end to end or check how well its tests cover it.
- I did not read kandev's replay or its web client.
- I did not confirm that AO has no multi-user mode beyond the shared password and paired-device auth I read.
- I did not read goose's permission code.
- I did not check Ghosty Teams, AionUi or Open Walnut beyond one-line README descriptions.
- Star counts and licences come from the GitHub API on 2026-11-19.