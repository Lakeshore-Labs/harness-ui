# How the bridge maps ACP to AG-UI

The Go side is an AG-UI server and an ACP client. AG-UI defines the run (a `RunAgentInput` in, an
event stream out); it defines no thread list, history or rejoin, so the thread routes follow
assistant-ui's durable threads (`docs/runtimes/ag-ui/durable-threads.mdx`). Each row below says
what the bridge does, the spec or reference source it follows, and the recording or test that
proves it. Recordings named `scripted-*` are written from the ACP schema where no harness produces
the feature on demand; the rest are real Claude Code, Codex and Pi traffic (`traffic/`).

SDKs: `github.com/coder/acp-go-sdk` (ACP v1 and its typed unstable additions) and the AG-UI Go SDK
(`ag-ui-protocol/ag-ui/sdks/community/go`). AG-UI 1.0 exactly (`@ag-ui/core` schemas): integer ms
timestamps, no fields outside the schema; ACP data AG-UI has no field for goes in an event's
standard `metadata`.

## HTTP

AG-UI's client has stop (`abortRun`), leave (`detachActiveRun`) and rejoin (`connectAgent`). Over
HTTP a stop and a leave are both a closed request, so each kind of client has its run route.

`server.AGUI` is plain AG-UI, for any AG-UI client (`HttpAgent`, CopilotKit), at the path the host
mounts it on, as AG-UI's server integrations take theirs (the CLI: `-agui`, default `/agent`). The
thread is named in the body, so a host that checks ownership by path doesn't mount it; the run continues the ACP session its `state.sessionId` names (every state snapshot
carries it), or starts one with the run's tools; closing the request stops the run
(`session/cancel`); a run with nothing new to send only shows the state.

The thread routes, relative to the handler's mount:

| Route | Does |
|---|---|
| `POST /threads` `{tools, system}` | `session/new`; returns `{id}` (assistant-ui's thread-list `initialize` -> `remoteId`) |
| `POST /threads/{id}/runs` | `RunAgentInput` -> SSE. The run outlives the request: closing it only detaches. `resume[]` answers interrupts |
| `GET /threads` | `[{id, title, running, updatedAt}]`, newest first (`session/list`, every page) |
| `GET /threads/{id}`, `POST` `{tools, system}` | `{id, messages, running, runId, state}`; the first read opens the session (`session/load`). `state` is ours, so state shows on load. `running` and `runId` name a run to rejoin. A turn that waits only on frontend calls has none: its run finished, and a page that rejoined it would run the calls again (react-ag-ui runs every frontend call it is shown without a result) though the page before it may have run them. `messages` then has the calls unanswered, as CopilotKit restores a thread without running its tools; the user's next message answers them and continues the thread. `GET /threads` still lists the thread as `running` while its turn goes on |
| `GET /threads/{id}/stream` | the current run from its first event, then live (rejoin) |
| `GET /threads/{id}/state`, `POST` `{tools, system}` | the AG-UI state, also between runs: `STATE_SNAPSHOT`, then a `STATE_DELTA` per changed top-level key. AG-UI carries state only in runs, and harnesses change it between turns (commands, suggestions, usage, titles) |
| `POST /threads/{id}/cancel?run=` | `session/cancel`; the partial answer is kept. Before the prompt is sent, it is not sent. A cancel naming an older run does nothing |
| `POST /threads/{id}/steer` | `{messages}` -> `_session/steering` (the extension Claude, Codex and Pi advertise in `initialize` `_meta.steering`), `{steered}`; not steered, the client sends it as a run |
| `POST /threads/{id}/fork` | `session/fork`, `{id}` |
| `POST /threads/{id}/title` `{title}` | `session/set_title` |
| `DELETE /threads/{id}` | `session/delete`; refused while a turn is in progress |
| `POST /threads/{id}/mcp-apps` | an MCP App view's requests to the session's server: `mcp-apps/read-resource` (its HTML and `_meta.ui`), `tools/list`, `tools/call` (403 for a tool the server hides from apps), `resources/read`, `resources/list`; another method is 400, the server's error 502 |
| `GET /capabilities` | AG-UI's `AgentCapabilities`: `{custom: {fork, rename}}` (`session/fork` with `loadSession`; `sessionCapabilities.title`); no standard group covers thread operations; `false` is stated, as an omitted field means undeclared |
| `GET /options` | ACP `session/options {cwd}`'s `configOptions` as they are: what a new thread would start with, for the page to show before its first message makes the thread; 501 without `sessionCapabilities.options` | ACP (unstable) `session/options` MUST NOT create a session, so a new chat doesn't leave one behind. claude-34 |
| `POST /threads` `configOptions` | the page's options (as `GET /options` gave them, with its picks) -> `session/new`'s initial `configOptions` (`{configId, value}`, booleans with `type`), only to an agent with `sessionCapabilities.options` | ACP: initial values apply as `session/set_config_option` would, and clients MUST only send them when advertised. TestNewThreadOptions, claude-34 |

Steer, fork, title and delete answer 501 when the agent doesn't advertise them. A session the agent says
doesn't exist (`-32002`, on load, fork, title or delete) is 404. A run while one is in progress, a new message while the turn waits on the user that leaves a request open, or
a delete during a turn, is 409; bad input is 400; the host's `ErrForbidden` is 403; the agent's
other errors are 503.

## ACP client

- `initialize` advertises what the bridge handles: `elicitation.form` and `.url`, `plan`,
  `session.notices`, `.compaction`, `.promptSuggestions`, boolean config options, display terminals
  (`_meta.terminal_output`); `fs/*` and `terminal/*` only when the host gives `Options.Files` /
  `Options.Terminals`, and `subagents` (a child session's work shows in its parent's thread).
- Sessions: `session/new`; a thread the bridge doesn't hold opens with `session/load`, so it shows its
  history (`session/resume` has none). `Agent.Close` sends `session/close`. The host's
  `AdditionalDirectories` and `SystemPrompt` go with every session request; `New` fails if the agent
  doesn't advertise them, and an `override` system prompt needs `systemPrompt.mode.override`.
- Order: acp-go-sdk runs notification handlers in order and returns a response only after the
  handlers of earlier notifications, so a run finishes when `Prompt` returns. An agent request
  (permission, elicitation) runs concurrently with later notifications (`connection.go`), so a
  request and the update right after it translate in either order; both are valid AG-UI. So does
  the prompt's response with the updates after it (Claude reports a subagent's reply just after its
  turn ends): they can land before the run's end. That makes claude-11 and claude-41
  order-dependent end to end; their golden tests are the check.
- Prompt content: text and resource links always; image, audio and embedded resources only when
  `promptCapabilities` allows, else 400.
- Session modes are not used: ACP's config options RFD says a client using config options uses only
  those, and ACP v2 removes modes.
- Signing in: `auth_required` (-32000) is a 401 whose body is that error, or `RUN_ERROR` code
  `auth_required`; the page offers the agent's `authMethods` (GET /auth), as Zed does. An agent
  method is `authenticate` (POST /auth): an `elicitation/create` tied to that request (a link: Codex's
  device code; a form: pi-acp's choice and code to paste) goes to the page as JSON-RPC frames it, with
  an `id` the page answers (a form has no `elicitationId`; the SDK keeps the agent's own id), one
  sign-in at a time. A terminal method (Claude's) is never
  `authenticate` (ACP): the host's `TerminalLogin` command runs it (POST /auth/terminal), its output
  to the page and the page's lines to its stdin, offered (`auth.terminal`) only when the host gives
  one; exit 0 is signed in, then one `auth/status` so the agent reads the login (Zed's
  `refresh_auth_status`). Signed in, the panel closes and nothing is resent (Zed's
  `authentication_succeeded`). The page's `useSignIn` is that mechanism and `SignIn` its plain view
  (`AgentThread`'s slot); a host draws its own with the hook (the workbench). Credentials and logout
  are the host's (`Agent.Conn()`).
  codex-06-sign-in, claude-42-sign-in, pi-13-sign-in, TestSignIn. Two departures from the auth-methods RFD, chosen:
  the command runs on pipes, not an interactive terminal (enough for Claude's `auth login`; a
  TUI-only login, such as the `claude /login` Claude offers over SSH or with `NO_BROWSER`, won't
  run); and after it the bridge follows Zed (one `auth/status`, nothing resent), not the RFD's
  reconnect, reinitialize and retry.

## ACP -> AG-UI

| AG-UI | From ACP | Why / proof |
|---|---|---|
| `RUN_STARTED` / `RUN_FINISHED` ids | the input's `threadId`, `runId` | the client matches runs by its own ids |
| `RUN_FINISHED` | `Prompt` returned: `cancelled` -> `outcome: {type: "cancelled"}`; another `stopReason` than `end_turn` in `result`; usage in `usage` | the run is the prompt turn; AG-UI's `TokenUsage` maps ACP's `Usage` field for field |
| `RUN_ERROR` | `Prompt` failed | |
| `RUN_ERROR` code `ENCODING_ERROR` | none: an event of the run that the AG-UI SDK refuses to encode. It is sent in that event's place, as the stream's last, and the turn is cancelled (`session/cancel`, as Stop does). A rejoin (`/stream`) replays to the same event and ends the same way; the thread takes its next message once the cancelled prompt returns. A reader that left is sent nothing and its turn goes on. The state stream is no run: it ends, and the page reconnects | AG-UI's HTTP+SSE transport: "A failure after the stream opens travels in-stream, as `RUN_ERROR`"; its ADK integration sends this code and cancels the unfinished execution (`endpoint.py`, `adk_agent.py`). TestUnsendableEventFailsRun |
| text / reasoning | chunks -> START/CONTENT/END, one message per ACP `messageId` | claude-16, codex-04 |
| `toolCallName` | `name`, else `title` | assistant-ui picks a renderer by name; `title` is per-call display text |
| `TOOL_CALL_START` | `tool_call` | |
| `TOOL_CALL_ARGS` | `rawInput`, once, final | ACP replaces input as it grows; AG-UI concatenates deltas |
| `TOOL_CALL_END` | the call leaves `pending`, or an interrupt | AG-UI END means the arguments are final |
| `TOOL_CALL_RESULT` | text of `content`, else `rawOutput`, else the status; `metadata.acp`: `title`, `kind`, `status`, `locations`, `content`, `rawOutput` | AG-UI requires a non-empty result |
| tool message `error` | a `failed` call's tool message in the history (thread, `MESSAGES_SNAPSHOT`): `error` is its result text, as `content`. Live `TOOL_CALL_RESULT` has no such field; its `metadata.acp.status` says `failed` | AG-UI's `ToolMessage.error` (`@ag-ui/core` `ToolMessageSchema`); react-ag-ui's conversion takes a string `error` as the part's `isError`. claude-03-deny, codex-03-deny |
| tool call state | `tool_call` sets, `tool_call_update` patches (unset keeps, null clears) | ACP update semantics |
| `parentMessageId` | the run's current assistant message: its latest assistant text, or the message the run's first call opened (`<toolCallId>-message`); reasoning and a user message end it. A call right after a steered message opens its message with an empty `TEXT_MESSAGE_START`/`END` | AG-UI: the parent is the assistant message that carries the call; its reference integrations send the current one (claude-agent-sdk `currentMessageId`). ACP calls name no message. react-ag-ui streams a call into the message it is streaming, so the history must match. TestToolCallParent, claude-31, `TestClientReplay` |
| calls open at turn end | END, then RESULT with the stop reason | a call must not spin after a cancel |
| `RUN_FINISHED` `outcome: interrupt` | every open agent request | one ACP turn spans several runs; claude-11 |
| approval interrupt | `session/request_permission` -> `reason: "tool_call"`, `toolCallId`, `{approved, reason?, optionId?}` (the agent's options in `metadata.acp`). An app call whose MCP call hasn't come yet is not named | react-ag-ui's `tool-approval.ts`; it never runs a call an interrupt has named. TestAppToolCallApproval |
| approval answer | the `optionId` the user picked, else an option by kind (`allow_*` for approved, else `reject_*`), never guessed from an id; `cancelled` -> cancelled | Codex's reject id is `cancel` |
| elicitation (form) | `elicitation/create` -> `reason: "input_required"`, `responseSchema`; `resolved` -> accept with the values, `cancelled` -> decline | AG-UI resume semantics; claude-08 |
| elicitation (url) | `input_required`, empty `responseSchema`, `metadata.acp {url, elicitationId}`; `resolved` -> accept. `elicitation/complete` is a no-op. Outside a session there is no thread to ask in: method not found | ACP: clients MAY use it. scripted-url-elicitation |
| turn ended while paused | nothing into the closed run; the next run opens with `MESSAGES_SNAPSHOT` (and the MCP apps' activities). A resume entry for a request no longer open is passed over | AG-UI: nothing after `RUN_FINISHED`; an unrecognised entry SHOULD proceed. TestTurnEndsWhilePaused |
| steered message | the user's message in the run, then `MESSAGES_SNAPSHOT` and each MCP app's `mcp-apps` activity again; held while no run is open. While a steer is unanswered the agent's updates wait, so a taken message lands where the user sent it | an agent may echo it first (dsh-acp; claude-agent-acp doesn't): the run shows the bridge's copy once; react-ag-ui takes every text message in a run as the assistant's, and a snapshot replaces them. AG-UI's `ToolMessage` has no field for the app a call shows, so the activity gives it again (claude-32). claude-21, claude-31 |
| new input | the trailing user message; a run with only resume entries or tool results prompts nothing | AG-UI allows a run without a new message |
| user content parts | `text` -> text; inline `image`/`audio` -> image/audio; a URL -> `resource_link`; other inline data -> embedded `resource` | claude-07 |
| quote | `metadata.quote` -> a Markdown blockquote before the message | ACP has no quote field. TestPromptQuote |
| interactables | `metadata.interactables` -> one text block before the message, in assistant-ui's wording (`unstable_formatInteractableSnapshot`) | as assistant-ui's AI SDK integration does; ACP has no field. TestPromptInteractables |
| `context` | a text block per entry (`description: value`) after the user's message, less instructions already in the system prompt | AG-UI: how context is injected "is the producer's business"; ACP's prompt-turn example puts the user's text first. claude-14, claude-19 |
| page instructions | `{system}` on the request that opens the thread -> `systemPrompt` on `session/new` / `session/load`, after the host's, when the agent advertises it; else in each prompt | as a context entry they were re-sent and kept in history every turn (claude-25, claude-26) |
| `forwardedProps` | the prompt's `_meta["ag-ui/forwardedProps"]` | ACP's extension point; claude-14 |
| app tools | `RunAgentInput.tools` -> an MCP server per session on the ACP connection (`{type: "acp"}`, `mcp/message`), offered when the session opens; later changes via `tools/list_changed`. A tool's JSON Schema `title` (the page's name for it) is its MCP `title`: AG-UI's `Tool` has none, and react-ag-ui sends only name, description and parameters (TestAppToolTitle) | ACP has no client tools but MCP. Offered only with the run, a reopened thread's first prompt had none (Claude, 0/5) |
| app tool call | the agent's MCP `tools/call` -> `TOOL_CALL_START/ARGS/END`; the run finishes `success` with `pendingToolCallIds`; a later run's role-`tool` message answers it (text, inline images). A run that answers every open request the client was shown (at least one, all of them calls) and brings a new user message continues the thread (AG-UI 1.0, Frontend tools: "a failure is still an answer"; react-ag-ui answers pending calls with an error when the user sends): the calls get the answers, the turn is cancelled (`session/cancel`), and once its prompt returns the message is the next `session/prompt`, as Zed starts a turn (`acp_thread.rs` `run_turn`). The agent may take the cancel before the answers; the history keeps them, after the run that asked. A request the client was never shown (it came after the run finished) ends with the turn. The agent's own report of the call is the same call: matched by the tool call id the MCP request names (the MCP-over-ACP RFD's `toolCallId`, ACP schema v1.35.0, read off the stream until acp-go-sdk decodes it), else by the `mcp__<server>__<tool>` name and the arguments. A served tool's UI links by the id alone; a page tool's report must also be marked by its name, which holds it back until its MCP call comes, and a replayed call's UI is by name (no MCP call): ACP's tool call names no MCP server or tool, so a harness that renames MCP tools (Pi: `get-time` reported as `get_time`) loses those two | AG-UI's frontend-tool flow. react-ag-ui runs every call it is shown without a result, so a call shows when its MCP call comes. pi-04-app-tool, claude-18, claude-24, TestParallelAppToolCalls, TestMessageWithAnswersContinuesThread |
| a session's MCP servers | `Session.Servers` served on the connection, with the upstream's `instructions` in `server/discover`; a `tools/call` or `resources/read` carries the agent's `_meta` (less `io.modelcontextprotocol/*`) plus `harness-ui/sessionId` and `harness-ui/toolCallId`, set only by the bridge | MCP `_meta` with our prefix; an agent may call before `session/new` returns. TestServers |
| a session's MCP server's tool changes | with `ToolListChangedHandler: agent.ToolListChanged` on its client, the server's `notifications/tools/list_changed` relists its tools and adds, replaces or removes them on the served server, whose SDK sends `tools/list_changed` on the agent's subscription. A call to a server that advertises `tools.listChanged` also relists before its result goes back | MCP list_changed. The relist after a call is ours: the go-sdk sends list_changed 10ms after the change (debounced), so after the call's result, and the agent's next `tools/list` in the turn would miss it. TestServedToolListChanged |
| host MCP servers | `Options.MCPServers` -> `mcpServers` on `session/new` / `session/load` | claude-14 |
| MCP App view | a tool result whose tool has a UI (MCP Apps `_meta.ui.resourceUri`) -> an `mcp-apps` activity `mcp-app-<toolCallId>` `{toolCallId, resourceUri, serverId, result}`; in a loaded history, the result's text | claude-30-mcp-app, pi-06-mcp-app |
| non-text content | an image, audio or resource in a message chunk -> `ACTIVITY_SNAPSHOT` `acp:content` | AG-UI messages are text; activities carry the rest. scripted-agent-content |
| notice | `notice` -> `acp:notice` activity, not in the history | ACP: "not part of session history". scripted-notice-suggestion |
| compaction | `compaction_update` / `compaction_summary_chunk` -> one `acp:compaction` activity per id | claude-15 |
| subagent | the parent's `subagent_update` (sent before any of the child's traffic) -> an `acp:subagent` activity `subagent-<childId>`, the child's ACP data (title, description, capabilities, state); state running or requires_action -> `SUBAGENT_STARTED` {subagentRunId: the child's session id, name: its title, description}; idle -> `SUBAGENT_FINISHED`, an error -> `SUBAGENT_ERROR` (the idle state in `metadata.acp`); a run that ends on the user -> `SUBAGENT_FINISHED` suspended, with the child's interrupts; a reused child, a new segment | AG-UI's subagents; its history keeps no subagent, so the activity carries the title and state through a reload. claude-37 |
| a child's work | the child session's updates, permission requests and elicitations, routed to its parent's thread: translated as the parent's, each event, interrupt and history message attributed (`subagentRunId`); its state updates (config options, usage, session info, commands, plans) are kept for the child and not sent | AG-UI's `Attributable`. A child hangs on a tool call only by ACP's `{type: "session"}` content. AG-UI state is run-scoped, "There is no such thing as per-subagent state", and an attributed delta patches the run's one document, so a child's would replace the thread's (its title, from its session info, names it). claude-37, TestChildStateStaysTheChilds |
| inter-session message | each view of a `session_message` (`session_message_chunk` appended) -> an `acp:session_message` activity `message-<sessionId>-<messageId>` in its session's scope: the parent's outgoing task and incoming reply, the child's incoming task | AG-UI has no message between agents. A client draws the parent's message to a child as the child's card (Zed, subagent_card.rs). claude-37 |
| a call's ACP data before its result | a tool call shown without its result (waiting to be allowed, running): its ACP data -> an `acp:tool` activity `tool-<toolCallId>`: `{toolCallId}` and the call's ACP data as its result's `metadata.acp` carries it (title, kind, content as it runs), re-sent whole when what it shows changes (not its status alone); the result supersedes it. `TOOL_CALL_START` names the tool (ACP's `name`), which can differ from the title the harness shows (Pi's MCP tools), so a waiting call's line has its title from it | AG-UI has no event for a call's data before its result (`TOOL_CALL_RESULT` is final). A restored message lists its calls, then their activities (known.mjs, toolActivityOrder). claude-10, pi-07, TestWaitingCallTitle |
| display terminal | `_meta.terminal_info`, `terminal_output_delta` (appended), `terminal_output` (replaced), `terminal_exit` -> an `acp:terminal` activity `terminal-<toolCallId>`, re-sent whole; it outlives its call | the extension Claude, Codex and Pi share. claude-23 |
| `STATE_SNAPSHOT` | each run's start | |
| `STATE_DELTA` | `configOptions`, `usage`, `sessionInfo`, `commands`, `plans` (`plan`, `plan_update`, `plan_removed`), as ACP types them | claude-16 |
| prompt suggestions | `prompt_suggestions_update` -> state `suggestions` | sent after the turn, so they reach the UI on the state stream. scripted-notice-suggestion |
| config changes | the client's `state.configOptions` -> `session/set_config_option` for each value that differs from what the client was last shown, before the prompt; on a run that resumes a waiting turn, at once, before its answers | diffing against the session would undo the agent's own changes. ACP sets an option "at any point during a session, whether the Agent is idle or generating a response" (Session Config Options); a refused change leaves the agent's value shown and the answers still go. scripted-boolean-option, TestConfigChangeWhileTurnWaits |
| history | the events folded into AG-UI messages; `session/load`'s replay goes through the same translation | claude-09 |
| minted ids | `<runId>-<n>` | the client's run ids are unique, so ids stay unique across restarts and output is reproducible |

Updates between runs (Pi greets before the first prompt) are held and translated at the next run's
start.

## Not mapped

- Regenerate, edit and branches: ACP cannot rewind a session. Forking a whole thread is offered.
- Archiving: no harness advertises `session/archive`.
- A steer the agent takes as its turn ends shows only in its history.
