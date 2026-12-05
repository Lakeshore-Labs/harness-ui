# Multi-harness agent interfaces: Multica, ACP, AG-UI, MCP, pi, and other orchestrators

Everything below was read from repository source or specs via `gh api` on 2026-11-19. No files in the repo were changed. 

## A. Interfaces, per item

### 1. Multica

Repo: https://github.com/multica-ai/multica (HEAD `ec943222`). File: `server/pkg/agent/agent.go`, https://github.com/multica-ai/multica/blob/main/server/pkg/agent/agent.go. Its header says it "mirrors the happy-cli AgentBackend pattern".

```go
type Backend interface {
	// Execute runs a prompt and returns a Session for streaming results.
	Execute(ctx context.Context, prompt string, opts ExecOptions) (*Session, error)
}

type Session struct {
	CleanupRequired bool
	Supplement      func(context.Context, string) error // additional human instruction into the active turn; nil = unsupported
	SupplementReady func() bool
	ToolActivity    func() (int32, time.Duration)
	InterruptBackgroundTools func() bool
	TerminalObserved func() bool
	Messages <-chan Message   // closed when the agent finishes, before Result is sent
	Result   <-chan Result    // exactly one value
}

type Message struct {
	Type      MessageType // "text" "thinking" "tool-use" "tool-result" "status" "error" "log"
	Content, Tool, CallID string
	Input     map[string]any
	Output, Status, Level string
	SessionID string        // backend session id, for early resume-pointer pinning
}

type Result struct {
	Status string // "completed","failed","aborted","timeout","cancelled"
	Output, Error string
	DurationMs int64
	SessionID string
	Usage map[string]TokenUsage
	ResumeRejected, ResumeRejectedTransient bool // ...
}
```

`ExecOptions` includes `Cwd`, `Model`, `SystemPrompt`, `ResumeSessionID`, `ResumeExpected`, `McpConfig json.RawMessage`, `ThinkingLevel`, `TaskToken` and `MulticaServerURL`.

- **Prompt:** one call, `Execute(ctx, prompt, opts)`, one process per run.
- **Streaming:** the `Messages` channel carries seven flat event kinds. The final outcome arrives once on `Result`.
- **Stop:** cancel the `ctx`. There is no `Cancel` method.
- **Message during a run:** the optional `Session.Supplement` and `SupplementReady` hooks.
  - Pi uses the RPC `steer` command (`pi_supplement.go`). A queued reply is "not a delivery receipt", so delivery is confirmed by observing the user `message_start`.
  - Claude uses SDK control-session hooks (`UserPromptSubmit`, `PreToolUse`, `Stop` and others, in `claude_supplement.go`). Its own comment says "No supplement is ever a new user prompt."
- **Resume:** `ExecOptions.ResumeSessionID` in, `Result.SessionID` out. The ACP-based backends (`acp_session.go`) call `session/resume` or `session/load`. Claude uses `--resume <id>`. Codex uses `thread/resume`. Pi uses `--session <path>`.
- **Tool permissions:** not surfaced to a user. This part is observation plus inference.
  - Claude runs with `--permission-mode bypassPermissions` (`claude.go:1187`). Observation.
  - Codex sets `"approvalPolicy": nil, "sandbox": nil` (`codex.go:2079`). It auto-grants app-server permission requests ("granting empty turn-scoped profile", `codex.go:3015`). Observation.
  - Inference: Multica is an autonomous-task runner, so it has no interactive permission channel at the `Backend` level.
- **MCP:** a single `McpConfig json.RawMessage` is translated per backend (`mcp_config.go` and the per-backend files).
  - Claude gets `--mcp-config <file>`.
  - Codex gets a daemon-managed `[mcp_servers.*]` block in `$CODEX_HOME/config.toml`.
  - Pi has no native MCP flag, so a generated `mcp-extension.mjs` is loaded via `--extension` (`pi.go:1265`).
  - Opencode gets its own file (`opencode_mcp.go`).

Shape: the Go interface is a single method, and everything else is per-backend adapters that spawn a CLI. Interactive concerns are bolted on as optional closures (`Supplement`), and permission and client tools are not modelled.

### 2. Agent Client Protocol (ACP)

Repo: https://github.com/agentclientprotocol/agent-client-protocol (formerly Zed's; latest release `schema-v1.33.0`). Docs are under `docs/protocol/{v1,v2}/`. Schemas are `schema/v1/{meta.json,schema.json}` and `schema/v2/…`. The Go SDK is https://github.com/coder/acp-go-sdk (v0.20.0, 2026-11-18).

**There are two live protocol versions.** v2 is still labelled draft. Quoted from `schema/v1/meta.json` and `schema/v2/meta.json`:

```
v1 agentMethods : initialize, authenticate, session/new, session/load, session/set_mode,
                  session/set_config_option, session/prompt, session/cancel, session/list,
                  session/delete, session/resume, session/close, logout
v1 clientMethods: session/request_permission, session/update, fs/write_text_file, fs/read_text_file,
                  terminal/create|output|release|wait_for_exit|kill, elicitation/create, elicitation/complete
v1 protocol     : $/cancel_request

v2 agentMethods : initialize, auth/login, session/new, session/set_config_option, session/prompt,
                  session/cancel, session/list, session/delete, session/resume, session/close,
                  tool_call/cancel, terminal/cancel, auth/logout
v2 clientMethods: session/request_permission, session/update, elicitation/create, elicitation/complete
```

Unstable (`meta.unstable.json`) adds `session/fork`, `session/archive`, `session/status`, `mcp/message`, `providers/*`, `proxy/*` and others.

**v1 details** (`schema/v1/schema.json`, `docs/protocol/v1/prompt-turn.mdx`):
- `PromptRequest {sessionId, prompt: ContentBlock[]}`, and the response is `{stopReason}`. The request stays pending until the turn ends.
- `session/update` kinds, from the `docs/protocol/v1/prompt-turn.mdx` table: `user_message_chunk`, `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan`, `available_commands_update`, `current_mode_update`, `config_option_update`, `session_info_update`, `usage_update`, plus unstable `notice` and `compaction_update` / `compaction_summary_chunk`.
- Cancel is the `session/cancel {sessionId}` notification. The client MUST answer all pending permission requests with outcome `cancelled`.
- `session/request_permission` takes `{sessionId, toolCall, options: PermissionOption[]}`. Each option has `{optionId, name, kind: allow_once|allow_always|reject_once|reject_always}`. The response is `{outcome: {outcome:"cancelled"} | {outcome:"selected", optionId}}`.
- Client-provided capabilities: `ClientCapabilities {fs:{readTextFile,writeTextFile}, terminal:bool, session, auth, elicitation}`.
- Elicitation (`elicitation/create`) is in the stable v1 client methods.
- MCP servers are passed by the client in `session/new`, `session/load` and `session/resume` as `mcpServers: McpServer[]`. Stdio is the baseline. `http` and `sse` are gated by `agentCapabilities.mcpCapabilities`.
- `AgentCapabilities {loadSession, promptCapabilities, mcpCapabilities, sessionCapabilities, auth}`.

**v2 changes** (`docs/protocol/v2/migration.mdx`, quoted):
- "The `session/prompt` response no longer ends the turn. It acknowledges acceptance. Foreground progress and completion arrive as `state_update` notifications."
- `state_update` carries `running`, `idle`, `requires_action` or `unknown`, with the stop reason on the idle update. A failure after insertion arrives as an idle update with `stopReason: "error"`.
- "The Client file system, terminal execution, and session modes APIs are gone … Use client-provided MCP servers when the Agent needs Client-side tools." `session/load` is removed; use `session/resume` with `"replayFrom": {"type":"start"}`.
- Mid-turn user messages: "Clients may send `session/prompt` while foreground work is active … a v2 Agent MUST NOT reject a prompt only because work is active: it inserts it right away or holds it and inserts it later, in the order received." `session/prompt` gains an `idempotencyKey`.
- Cancel: `session/cancel` is still a notification. Confirmation is an idle `state_update` with `cancelled`. The agent cancels its own pending permission requests individually with `$/cancel_request`.
- Added: `tool_call/cancel`, `terminal/cancel`, `subagent_update`, `session_message`, and `tool_call_update` as an upsert (the first update creates the call).

**Client tools.** v1 has no generic way for a client to offer tools beyond the fs and terminal methods. v2 deletes those and says to offer tools as an MCP server. The RFD `docs/rfds/mcp-over-acp.mdx` (draft, targets MCP 2026-07-28) adds the mechanism:

```json
"mcpServers": [{ "type": "acp", "name": "project-tools", "serverId": "project-tools:7a72" }]
```

The agent then sends the client `mcp/message` requests (`tools/call` and so on) over the ACP connection. Quoted: "Let an ACP client or proxy supply tools to an agent using the ACP connection it already has." It is unstable, and coder's Go SDK has `UnstableMessageMcp`.

**Implementers** (`docs/get-started/agents.mdx`). Native or listed:
- Gemini CLI, Goose, Kimi, Kiro, Cursor, Copilot CLI (public preview), OpenCode, OpenHands, Qwen Code, Mistral Vibe, Junie, Cline, Augment, Hermes, OpenClaw, Factory Droid.

Via adapters:
- Claude Agent, via `zed-industries/claude-agent-acp`.
- Codex CLI, via `agentclientprotocol/codex-acp`.
- Pi, via the third-party `svkozak/pi-acp`, not an official pi surface.

**Go SDK:** `coder/acp-go-sdk` v0.20.0. Its README says the `Agent` and `Client` interfaces "are the stable methods of ACP schema 1.25.0", and its `schema/version` file pins the schema release. Two others are listed (`ironpark/acp-go`, `eino-contrib/acp`). I found no v2 support in coder's SDK, but I only grepped its README for "v2". Treat that as unverified.

### 3. Other orchestrators

**Vibe Kanban** (https://github.com/BloopAI/vibe-kanban, `crates/executors/src/executors/mod.rs`):

```rust
pub trait StandardCodingAgentExecutor {
    fn use_approvals(&mut self, _approvals: Arc<dyn ExecutorApprovalService>) {}
    async fn spawn(&self, current_dir:&Path, prompt:&str, env:&ExecutionEnv) -> Result<SpawnedChild, ExecutorError>;
    /// Continue a session, optionally resetting to a specific message.
    async fn spawn_follow_up(&self, current_dir:&Path, prompt:&str, session_id:&str,
                             reset_to_message_id:Option<&str>, env:&ExecutionEnv) -> Result<SpawnedChild, ExecutorError>;
    fn normalize_logs(&self, raw_logs_event_store: Arc<MsgStore>, worktree_path:&Path) -> Vec<JoinHandle<()>>;
    fn default_mcp_config_path(&self) -> Option<PathBuf>;
}
pub struct SpawnedChild { pub child: AsyncGroupChild,
    pub exit_signal: Option<ExecutorExitSignal>,   // Executor -> Container
    pub cancel: Option<CancellationToken> }        // Container -> Executor
```

Permission uses a host-side service injected into the executor (`crates/executors/src/approvals.rs`):

```rust
pub trait ExecutorApprovalService: Send + Sync {
    async fn create_tool_approval(&self, tool_name:&str) -> Result<String,_>;
    async fn create_question_approval(&self, tool_name:&str, question_count:usize) -> Result<String,_>;
    async fn wait_tool_approval(&self, approval_id:&str, cancel: CancellationToken) -> Result<ApprovalStatus,_>;
    async fn wait_question_answer(&self, approval_id:&str, cancel: CancellationToken) -> Result<QuestionStatus,_>;
}
```

Output is normalized into `NormalizedEntryType` (`UserMessage`, `AssistantMessage`, `ToolUse{tool_name,action_type,status}`, `Thinking`, `ErrorMessage`, `UserAnsweredQuestions`, ...). The shape is process-per-turn, with a follow-up that resumes by `session_id`.

**happy** (https://github.com/slopus/happy, `packages/happy-cli/src/agent/core/AgentBackend.ts`; this is Multica's stated model):

```ts
export interface AgentBackend {
  startSession(initialPrompt?: string): Promise<StartSessionResult>;      // {sessionId}
  sendPrompt(sessionId: SessionId, prompt: string): Promise<void>;
  cancel(sessionId: SessionId): Promise<void>;
  onMessage(handler: AgentMessageHandler): void;
  offMessage?(handler): void;
  respondToPermission?(requestId: string, approved: boolean): Promise<void>;
  waitForResponseComplete?(timeoutMs?: number): Promise<void>;
  dispose(): Promise<void>;
}
type AgentMessage =
  | {type:'model-output'; textDelta?; fullText?} | {type:'status'; status:'starting'|'running'|'idle'|'stopped'|'error'}
  | {type:'tool-call'; toolName; args; callId} | {type:'tool-result'; toolName; result; callId}
  | {type:'permission-request'; id; reason; payload} | {type:'permission-response'; id; approved}
  | {type:'fs-edit'; ...} | {type:'terminal-output'; data} | ...
interface AgentBackendConfig { cwd; agentName; transport: 'native-claude'|'mcp-codex'|'acp'; env?; mcpServers?: Record<string,{command,args?,env?}> }
```

It is the closest to what you need: a long-lived session with `sendPrompt`, `cancel` and `respondToPermission`, plus ACP as one of three transports.

**OpenCode server** (https://github.com/anomalyco/opencode, `services/site/src/docs/v1/content/server.mdx`). This is an HTTP and SSE API rather than a backend interface, but it is a clean wire shape:
- `POST /session`
- `POST /session/:id/message` (sends and waits)
- `POST /session/:id/prompt_async` (204)
- `POST /session/:id/abort`
- `POST /session/:id/permissions/:permissionID` with body `{response, remember?}`
- `POST /session/:id/fork`
- `GET /event` (SSE)
- The message body accepts `{messageID?, model?, agent?, noReply?, system?, tools?, parts}`.

I did not read the Emdash, Sculptor, claude-squad or Crystal sources. Treat their absence as not covered, not as having no interface.

What these converged on is stated in section C.

### 4. AG-UI

Repo: https://github.com/ag-ui-protocol/ag-ui. Files: `docs/concepts/tools.mdx`, `docs/concepts/interrupts.mdx`, `docs/sdk/js/core/types.mdx`, `docs/concepts/state.mdx`.

```ts
type RunAgentInput = {
  threadId: string; runId: string; parentRunId?: string
  state?: any; messages: Message[]; tools: Tool[]; context: Context[]
  forwardedProps: any; resume?: ResumeEntry[]
}
interface Tool { name: string; description: string; parameters: JSONSchema /* type:"object" */ }
type ResumeEntry = { interruptId: string; status: "resolved"|"cancelled"; payload?: any; metadata?: Record<string,any> }
type RunFinishedOutcome = { type:"success" } | { type:"interrupt"; interrupts: Interrupt[] }
type Interrupt = { id; reason; message?; toolCallId?; responseSchema?; expiresAt?; metadata?; subagentRunId? }
interface ToolMessage { id; role:"tool"; content:string; toolCallId:string; error?:string }
```

- **Frontend tools.** Quoted: "Client-defined tools are passed in `RunAgentInput.tools` so the agent can call back into application-specific frontend behavior." Per that doc, `tools` is only for client tools; backend tools stay in the backend.
- **Tool call events.** The events are `TOOL_CALL_START`, `TOOL_CALL_ARGS` (JSON deltas), `TOOL_CALL_END` and `TOOL_CALL_RESULT`.
- **Returning results.** The doc says: "the result is sent back to the agent as a 'tool message'" (`role:"tool"`, `toolCallId`, optional `error`).
- **Same run or new run?** The docs have no wire message for a client-to-agent result inside an open run. The only client-to-agent input is `RunAgentInput`, which opens a run. I found no sentence in `tools.mdx` or `events.mdx` that either requires or forbids the same run for plain frontend tools. Inference: results return in the messages of the next `RunAgentInput`, which implies the run ends at the tool call. This should be checked against CopilotKit and the SDK code.
- **Human-in-the-loop** is explicit and terminal. Quoted: "a terminal model where the run ends with an interrupt outcome, and the client starts a new run carrying per-interrupt responses." Of a tool-bound interrupt it says "the tool call and its resolution span two runs", and the resumed run emits `ToolCallResult` against the original `toolCallId`.
- **Contract rules.** A resume must use the same `threadId`, must address all open interrupts, is idempotent on `(threadId, interruptId, status, payload)`, and an expired interrupt produces `RunError`.
- **State.** `STATE_SNAPSHOT {snapshot}` replaces the state. `STATE_DELTA` carries JSON Patch (RFC 6902). `RunAgentInput.state` carries client state in.

### 5. MCP (latest revision 2026-07-28)

Sources: https://github.com/modelcontextprotocol/modelcontextprotocol, `schema/2026-07-28/schema.ts` and `docs/specification/2026-07-28/changelog.mdx`.

- **Multi Round-Trip Requests (MRTR) replace server-initiated requests.** Quoted from the changelog: "Servers return an `InputRequiredResult` (`resultType: "input_required"`) whose `inputRequests` field carries the requests for the additional information needed… Clients respond with `inputResponses` on a retry of the original request."

```ts
export type InputRequest  = CreateMessageRequest | ListRootsRequest | ElicitRequest;
export type InputResponse = CreateMessageResult | ListRootsResult | ElicitResult;
export interface InputRequiredResult extends Result {
  inputRequests?: InputRequests;   // keyed map of server-assigned id -> request
  requestState?: string;           // opaque; client echoes it back on retry
}
export interface InputResponseRequestParams extends RequestParams {
  inputResponses?: InputResponses; requestState?: string; }   // on tools/call, prompts/get, resources/read
```

  Results carry a required `resultType: "complete" | "input_required"`.
- **Elicitation:**

```ts
interface ElicitRequestFormParams { mode?: "form"; message: string;
  requestedSchema: { type:"object"; properties:{[k]:PrimitiveSchemaDefinition}; required?: string[] } }
interface ElicitRequestURLParams  { mode: "url"; message: string; url: string }
// ElicitResult: action: "accept" | "decline" | "cancel"; content only for form + accept
// ClientCapabilities.elicitation?: { form?: {}; url?: {} }
```

  `notifications/elicitation/complete` and `elicitationId` were removed; the client learns the outcome of a URL interaction by retrying the original request.
- **Sampling** is deprecated (SEP-2577) but still works. `CreateMessageRequestParams` has `tools?: Tool[]` and `toolChoice?`, gated by `ClientCapabilities.sampling.tools`. So sampling-with-tools is the only standard "model call with tools" path, and the tools there are the server's tools, executed by the client's model loop.
- **Client-offered tools to a server:** none in the spec. I grepped the draft schema for "client tool" and "reverse" and found nothing relevant. SEP-1006 "Bidirectional Tool Calls" exists as an issue but is closed with the label `dormant`, so it was not adopted. ACP's `mcp-over-acp` is the nearest mechanism, and it is the reverse direction (the client acts as the MCP server).
- Other changes: protocol sessions and the `initialize` handshake are removed (every request carries version and capabilities in `_meta`), and `server/discover` is added. Tasks moved to the extension `io.modelcontextprotocol/tasks`.

### 6. pi (https://github.com/earendil-works/pi)

**RPC mode.** `packages/coding-agent/docs/rpc-commands.md` and `src/modes/rpc/rpc-types.ts`:

```ts
export type RpcCommand =
 | { id?; type:"prompt"; message:string; images?:ImageContent[]; streamingBehavior?: "steer"|"followUp" }
 | { type:"steer"; message; images? } | { type:"follow_up"; message; images? }
 | { type:"abort" } | { type:"clear_queue" } | { type:"new_session"; parentSession?:string }
 | { type:"get_state" } | { type:"get_messages" }
 | { type:"set_model"; provider; modelId } | { type:"set_thinking_level"; level }
 | { type:"set_steering_mode"|"set_follow_up_mode"; mode:"all"|"one-at-a-time" }
 | { type:"compact"; customInstructions? } | { type:"set_auto_retry"; enabled } | { type:"abort_retry" }
 | { type:"bash"; command; excludeFromContext? } | { type:"abort_bash" }
 | { type:"switch_session"; sessionPath } | { type:"fork"; entryId } | { type:"clone" }
 | { type:"get_entries"; since? } | { type:"get_commands" } /* ... */
```

The prompt response is `{"type":"response","command":"prompt","success":true,"data":{"disposition":"started"|"queued"|"handled"}}`. Doc quote: "Failures after acceptance are reported through the normal event and message stream." During streaming, a prompt without `streamingBehavior` is an error. User dialogs go through `extension_ui_request` events on stdout (`select`, `confirm`, `input`, `editor`, which block until a matching `extension_ui_response` arrives on stdin, plus fire-and-forget methods), per `docs/rpc-extension-ui.md`.

**SDK** (`docs/sdk.md`, `src/core/agent-session.ts`):
- `createAgentSession(opts)` returns `{session}`.
- `session.prompt(text, {streamingBehavior})` resolves when the run finishes.
- `session.steer(text, images?)` and `session.followUp(text, images?)` return `"queued" | "handled"`.
- `session.abort()` stops the run and waits for idle. `session.waitForIdle()`, `session.subscribe(listener) => unsubscribe`, and `session.dispose()`.
- `customTools` configures tools. `SessionManager` owns the persisted entry tree, and `AgentSessionRuntime` adds `newSession`, `switchSession` and `fork`.

**Pi Durable** (`packages/durable`, `src/harness/types.ts`, README "Busy Conversations"):

```ts
interface Conversation {
  submit(submission: SubmissionDraft, context: Context): Promise<Submission>;
  submit(tx: Tx, submission: SubmissionDraft): Promise<SubmissionId>;
  abort(context: Context, options?: ConversationAbortOptions): Promise<void>;
  waitForIdle(context: Context): Promise<void>;
  watch(context: Context, window?: ConversationWindow): Promise<ConversationWatch>;
  fork(at: EntryId, options, context): Promise<Conversation>; /* configure, compact, reset, commit, context, entries */ }
type SubmissionDraft = { requestId?: string; notify?: SubmissionNotify } & (
  | { type:"input"; content: UserInput; whenBusy?: "steer"|"followUp"|"reject"; whenIdle?: "reject" }
  | { type:"write"; entry: ... } /* ... */ )
interface Submission { id; status(ctx); wait(ctx): Promise<SettledSubmissionRecord>; abort(ctx): Promise<"aborted"|"already_placed"|"settled"> }
```

- **Submit:** durable and idempotent on `requestId`. The default for a busy conversation is a follow-up.
- **Steer vs follow-up:** steers "are placed after the current tool round and join the running work". Follow-ups "start the next run".
- **Watch:** it returns committed state (the conversation view), and a reconnect resumes from an entry. "Everything a UI needs is committed state."
- **Suspension:** tools can return a `ToolPark` (sleep, or wait on a signal), and a signal is "a person's answer". That is the human-in-the-loop path.

There is also a tool-search extension, and the app `apps/p2` is an example host.

## B. Comparison table

| System | (i) Start a turn | (ii) Stream output | (iii) Stop | (iv) Message during turn | (v) Resume | (vi) Ask user / permission | (vii) Tools the client runs | (viii) Host tools to agent |
|---|---|---|---|---|---|---|---|---|
| Multica `Backend` | `Execute(ctx,prompt,opts)` | `Session.Messages` chan, then `Result` | cancel `ctx` | optional `Session.Supplement` (steer or hooks) | `ResumeSessionID` / `Result.SessionID` | none (bypass or auto-approve) | none | `McpConfig` JSON, translated per CLI |
| ACP v1 | `session/prompt` (pending until turn ends) | `session/update` notifications | `session/cancel` notification | not specified (agent-dependent) | `session/load` (replays) / `session/resume` | `session/request_permission`; `elicitation/create` | `fs/*`, `terminal/*` methods | `mcpServers` on session setup |
| ACP v2 (draft) | `session/prompt` acks insertion `{messageId}` | `session/update` incl. `state_update` | `session/cancel` then idle/`cancelled` | agent MUST insert or hold in order | `session/resume` + `replayFrom` | `session/request_permission` (+ `requires_action`); `elicitation/create` | none built in; client-provided MCP server (RFD `type:"acp"`) | `mcpServers` (stdio, http) |
| happy `AgentBackend` | `startSession` / `sendPrompt` | `onMessage` handler | `cancel(sessionId)` | not modelled | session id only | `permission-request` msg + `respondToPermission` | none | `mcpServers` map in config |
| Vibe Kanban executor | `spawn` | `normalize_logs` into `NormalizedEntry` | `CancellationToken` | new `spawn_follow_up` | `spawn_follow_up(session_id, reset_to_message_id)` | `ExecutorApprovalService` (tool + question) | none | `default_mcp_config_path` (config file) |
| OpenCode server | `POST /session/:id/message` or `prompt_async` | `GET /event` SSE | `POST /session/:id/abort` | a message to a busy session (not documented) | session id; `fork` | `POST .../permissions/:id` | none | server config; `tools` in message body |
| AG-UI | `POST RunAgentInput` | SSE events (`TEXT_*`, `TOOL_CALL_*`, `STATE_*`) | not defined in the docs I read | new run with `messages` | `threadId` plus `messages` / `state` | run ends with `outcome:interrupt`; resume via `resume[]` | `RunAgentInput.tools` (frontend tools) | not covered (backend defines its own) |
| MCP 2026-07-28 | `tools/call` | `_meta` progress, request-scoped notifications | `notifications/cancelled` (not read in detail) | n/a | stateless (`requestState` blob) | MRTR: `InputRequiredResult` with `elicitation/create` | none (sampling.tools is server-tools; SEP-1006 dormant) | native: it is MCP |
| pi RPC / SDK | `prompt` | events on stdout / `session.subscribe` | `abort` | `steer` / `follow_up` / `streamingBehavior` | `switch_session`, session files | `extension_ui_request` dialogs | not defined | MCP in pi (`docs/mcp.md`); `customTools` in the SDK |
| Pi Durable | `conversation.submit({type:"input"})` | `watch()` of committed view | `abort()` / `Submission.abort()` | `whenBusy: steer/followUp/reject`, `whenIdle` | durable by id; `fork`; `watch` from an entry | `ToolPark` plus signals | not defined (`write` entries for app events) | tool registry in the Harness |

## C. What they converged on

Common minimal interface:
1. Session identity: create, plus a resume by opaque id (ACP, Multica, Vibe Kanban, happy, OpenCode, pi, Durable).
2. Send a prompt. Return quickly, then stream (ACP v2 acknowledges first, pi RPC `disposition`, OpenCode `prompt_async`, Durable `submit`).
3. A stream of normalized events: assistant text, thinking, tool call (id, name, input, status), tool result, status, error, usage. Every system uses a flat kind list, and ACP calls tool calls "upserts" in v2.
4. Cancel as a separate operation that yields an explicit terminal state `cancelled`.
5. A permission or ask-user request that carries a correlation id, a set of options and a cancel path. It blocks the agent until answered (ACP, happy, Vibe Kanban, OpenCode, pi dialogs).
6. A way to pass tool servers into the agent, and the standard is MCP (ACP `mcpServers`, Multica `McpConfig`, happy `mcpServers`, pi `mcp.md`).
7. A mid-turn input with two named modes. pi and Durable call them steer (after the current tool round) and follow-up (after the run). ACP v2 only states "insert or hold in order".

Genuine differences:
- **Turn completion signal.** ACP v1 uses the request response, ACP v2 uses `state_update`, AG-UI uses `RunFinished`, Multica uses `Result`.
- **Mid-turn input.** ACP v1 does not define it, Multica and happy do not model it directly, ACP v2 and pi and Durable do.
- **Client-run tools.** Only AG-UI treats them as first class. ACP v1 had `fs` and `terminal`, and v2 replaces them with a client-hosted MCP server (an RFD). MCP has no standard.
- **Where interactive pauses live.** ACP and pi block inside the turn. AG-UI ends the run and starts a new one. MCP MRTR ends the request and retries it with answers.
- **State sync.** Only AG-UI (snapshot and JSON Patch) and Durable (committed view and `watch`) define it. ACP uses replay on resume.

## D. Adoptable standards

- **Host-to-harness: ACP (v1 now, v2 when stable) is the nearest standard.** It covers session new and resume, prompt, update stream, cancel, permission, MCP server passing, elicitation, usage, and the `mcpServers` hand-off of the host's tools. There is a Go SDK (`coder/acp-go-sdk`), and Claude (via adapter), Codex (via adapter), Gemini, OpenCode and others speak it. Pi is reachable only through the third-party `pi-acp`. Caveats:
  - v1 has no mid-turn message rule. v2 does, but v2 is a draft and the Go SDK targets schema 1.25.0.
  - ACP carries no user, permission or policy model beyond `request_permission`. The host owns that. Per the docs, `mcpServers` is how it grants tools. Adapters for Claude and Codex are separate processes.
  - ACP is not durable. Resume is `session/resume` and `loadSession`, with no submission ids (v2 adds `idempotencyKey`).
- **Harness-to-UI: AG-UI covers the frontend-tool and interrupt contract**, with an explicit state model, and it is the only one with `RunAgentInput.tools`. It does not give you a host-to-harness binding, it ends the run for an interrupt, and the same-run result question is not settled in the docs. If you want the UI to run tools inside one turn, ACP v2 with `mcp-over-acp` is closer, but that is a draft.
- **Not adoptable as-is:** MCP for client-offered tools (no standard), and Multica or happy interfaces, which are in-process Go or TypeScript and lack permission and client tools. They are good models for an adapter layer.
- **Pi Durable's `submit(whenBusy)/abort/watch`** is the best-specified shape for mid-turn input and replayable UI state. It is pi-specific.

## E. Could not find or verify

- I did not read Emdash, Sculptor, claude-squad or Crystal. I also did not read ComposioHQ's `agent-orchestrator`; the search returned a different repo (`OrchestratorInc/agent-orchestrator`) and I did not open it.
- AG-UI: no explicit statement on whether a frontend-tool result may arrive inside the same run. My "run ends" reading is inference from `RunAgentInput` being the only client-to-agent input. Check the TypeScript client and CopilotKit source.
- Multica permission handling: I only inferred "no user-facing permission channel" from the flags `bypassPermissions` and `approvalPolicy: nil` plus an auto-grant log line. I did not trace all 30+ backends. The ACP-based ones may relay `session/request_permission` somewhere I did not read.
- ACP v2: still labelled draft, and I did not verify which agents or SDKs implement v2. The `mcp-over-acp` RFD is a draft, and it was not read past the first 80 lines.
- Whether coder's SDK has v2 support: unverified (only the README was grepped).
- OpenCode: busy-session behaviour for a second message is not in the docs page I read.
- MCP cancellation: I did not read it in the 2026 revision.

Key local files: `/tmp/r1/agent.go` (Multica interface), `/tmp/r2/meta*.json` and `/tmp/r2/v2_migration.mdx` (ACP), `/tmp/r3/schema.ts` (MCP), `/tmp/r4/*.mdx` (AG-UI), `/tmp/r5/{rpccmd.md,rpctypes.ts,ht.ts}` (pi).