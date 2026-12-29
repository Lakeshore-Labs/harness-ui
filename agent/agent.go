// Package agent is an AG-UI agent backed by an ACP agent. It offers AG-UI's agent operations
// (run, and in time connect and abort) over the ACP sessions of one connection the host
// provides, translating with agui. It keeps only live sessions and their current run; the
// harness keeps everything durable.
package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"iter"
	"maps"
	"os/exec"
	"slices"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/internal/agui"
)

// Agent is one ACP connection: one harness process, container or remote agent, serving many
// sessions (threads). The host decides which users reach which Agent.
type Agent struct {
	conn  *acp.ClientSideConnection
	opts  Options
	caps  acp.SessionCapabilities // what the agent's sessions support
	acp   bool                    // the agent reaches MCP servers over ACP: sessions get app tools
	steer bool                    // the agent takes _session/steering
	load  bool                    // the agent loads sessions (session/load), replaying their history
	takes acp.PromptCapabilities  // the prompt content the agent takes besides text and links
	init  acp.InitializeResponse

	mu       sync.Mutex
	web      httpTools // the app's tools over HTTP, for an agent that has no MCP-over-ACP
	sessions map[acp.SessionId]*session
	parents  map[acp.SessionId]acp.SessionId                                                                   // each child session (ACP subagent) the agent announced, to its parent
	apps     map[acp.McpServerAcpId]*appTools                                                                  // the sessions' app tools servers
	attr     *attributions                                                                                     // the tool call each mcp/message request names (RFD toolCallId)
	appIDs   int                                                                                               // app tools server ids minted (ACP: never reused)
	ask      atomic.Pointer[func(context.Context, acp.CreateElicitationRequest) acp.CreateElicitationResponse] // the running Authenticate's
}

// Options are what the host gives every session.
type Options struct {
	Cwd string // the sessions' working directory (absolute)
	// CwdFor, when set, is the working directory for the request ctx comes with (e.g. the caller's
	// home), in place of Cwd: sent in session/new, load and fork, and to session/list.
	CwdFor     func(ctx context.Context) string
	MCPServers []acp.McpServer // the host's tools for the agent (ACP session/new mcpServers)
	// AppTools names the MCP server under which the agent gets the app's own tools (AG-UI
	// RunAgentInput.tools); the agent shows its tools by this name. Nil offers none.
	AppTools *mcp.Implementation
	// Open is what the host decides for a session as it opens or reopens (session/new, load),
	// called with that request's ctx (its values, not its cancellation). sessionID is "" for
	// session/new, as the agent may call a server before session/new answers (MCP-over-ACP): a
	// call names its session in its _meta (MetaSessionID) once there is one. Close releases a
	// session and its servers (when idle: the host's choice); the next request reopens it, with
	// Open again. An error refuses the open. Nil: no servers, and SystemPrompt below. It runs
	// whether or not the agent takes MCP-over-ACP (for the system prompt); its servers are
	// closed unused when it doesn't (Initialized().AgentCapabilities.McpCapabilities.Acp).
	Open func(ctx context.Context, sessionID string) (Session, error)
	// AdditionalDirectories are workspace roots besides Cwd (absolute); SystemPrompt adds to or
	// replaces the agent's instructions. Both need the agent's capability (New fails without it).
	AdditionalDirectories []string
	SystemPrompt          *acp.SystemPrompt
	// Files and Terminals answer the agent's requests to read and write files and to run
	// commands on the client side (ACP fs/*, terminal/*), e.g. in the host's sandbox: the bridge
	// does neither itself. Each is offered to the agent only when given.
	Files     Files
	Terminals Terminals
	// TerminalLogin is the command that runs a terminal sign-in method (ACP: the agent's own
	// command with the method's args and env), for Login; made with exec.CommandContext on ctx.
	// Only when it is given is the agent told the client can run one (auth.terminal), as ACP
	// requires, so that it offers them (Claude's subscription and Console logins).
	TerminalLogin func(ctx context.Context, m acp.AuthMethodTerminalInline) *exec.Cmd
}

// Session is what the host decides for a session as it opens (Options.Open).
type Session struct {
	// Servers are the session's own MCP servers, served to the agent over ACP (MCP-over-ACP)
	// under their map keys, and closed with the session. A tool call or resource read forwarded to
	// them names the session and the agent's tool call in its _meta (MetaSessionID, MetaToolCallID),
	// which the server's handler reads from the request; a tool call also in the client call's ctx
	// (SessionID, ToolCallID). An MCP App view's call names its thread the same way; a client whose ElicitationHandler is Elicit has its server's questions asked in
	// the thread. A client whose ToolListChangedHandler is ToolListChanged has the tools served
	// follow its server's (MCP list_changed). A server that advertises tools.listChanged (the
	// go-sdk's default) has its tools listed again after each call, so a tool it adds in a call
	// is the agent's to call in the same turn. A call the agent makes while session/new is still
	// open (ACP allows it) names no session. A host's *mcp.Server connects in memory (mcp.NewInMemoryTransports) with the ctx
	// Open got, and its handlers run on that ctx: read the call's ids from its _meta.
	Servers map[string]*mcp.ClientSession
	// SystemPrompt replaces Options.SystemPrompt for this session, the page's instructions after
	// it, on every open. The agent must take it, or the open fails.
	SystemPrompt *acp.SystemPrompt
}

// Files reads and writes text files for the agent (ACP fs/read_text_file, fs/write_text_file).
type Files interface {
	ReadTextFile(context.Context, acp.ReadTextFileRequest) (acp.ReadTextFileResponse, error)
	WriteTextFile(context.Context, acp.WriteTextFileRequest) (acp.WriteTextFileResponse, error)
}

// Terminals runs commands for the agent (ACP terminal/*).
type Terminals interface {
	CreateTerminal(context.Context, acp.CreateTerminalRequest) (acp.CreateTerminalResponse, error)
	TerminalOutput(context.Context, acp.TerminalOutputRequest) (acp.TerminalOutputResponse, error)
	WaitForTerminalExit(context.Context, acp.WaitForTerminalExitRequest) (acp.WaitForTerminalExitResponse, error)
	KillTerminal(context.Context, acp.KillTerminalRequest) (acp.KillTerminalResponse, error)
	ReleaseTerminal(context.Context, acp.ReleaseTerminalRequest) (acp.ReleaseTerminalResponse, error)
}

// New initializes the ACP agent on stream.
func New(ctx context.Context, stream io.ReadWriter, opts Options) (*Agent, error) {
	if opts.MCPServers == nil {
		opts.MCPServers = []acp.McpServer{}
	}
	a := &Agent{opts: opts, sessions: map[acp.SessionId]*session{}, apps: map[acp.McpServerAcpId]*appTools{}, attr: newAttributions(stream)}
	a.conn = acp.NewClientSideConnection(client{a}, stream, a.attr)
	go func() { // the agent is gone, and its sessions with it: so are their servers
		<-a.conn.Done()
		a.mu.Lock()
		apps := slices.Collect(maps.Values(a.apps))
		a.mu.Unlock()
		a.drop(apps...)
		a.web.close()
	}()
	caps := acp.ClientCapabilities{
		Elicitation: &acp.ElicitationCapabilities{Form: &acp.ElicitationFormCapabilities{}, Url: &acp.ElicitationUrlCapabilities{}},
		Plan:        &acp.PlanCapabilities{},
		Subagents:   &acp.SubagentCapabilities{}, // a child session's work shows in its parent's thread, as AG-UI subagents
		Fs:          acp.FileSystemCapabilities{ReadTextFile: opts.Files != nil, WriteTextFile: opts.Files != nil},
		Terminal:    opts.Terminals != nil,
		Auth:        acp.AuthCapabilities{Terminal: opts.TerminalLogin != nil},
		Session: &acp.ClientSessionCapabilities{Notices: &acp.NoticeCapabilities{}, Compaction: &acp.CompactionCapabilities{},
			PromptSuggestions: &acp.PromptSuggestionsCapabilities{},
			ConfigOptions:     &acp.SessionConfigOptionsCapabilities{Boolean: &acp.BooleanConfigOptionCapabilities{}}},
	}
	// Commands' output as they run, on their tool calls (_meta.terminal_info/_output/_exit: the
	// display terminal extension Claude, Codex and Pi share), with chunks appended.
	caps.Meta.Set("terminal_output", true)
	caps.Meta.Set("terminal_output_delta", true)
	r, err := a.conn.Initialize(ctx, acp.InitializeRequest{ProtocolVersion: acp.ProtocolVersionNumber, ClientCapabilities: caps})
	if err != nil {
		return nil, err
	}
	a.init = r
	a.caps = r.AgentCapabilities.SessionCapabilities
	a.acp = r.AgentCapabilities.McpCapabilities.Acp
	a.load = r.AgentCapabilities.LoadSession
	a.takes = r.AgentCapabilities.PromptCapabilities
	if len(opts.AdditionalDirectories) > 0 && a.caps.AdditionalDirectories == nil {
		return nil, errors.Join(ErrUnsupported, errors.New("additional directories"))
	}
	if err := a.acceptsPrompt(opts.SystemPrompt); err != nil {
		return nil, err
	}
	var steering struct{ Supported bool }
	_ = r.Meta.Get("steering", &steering) // absent: not supported
	a.steer = steering.Supported
	return a, nil
}

// Initialized is the agent's initialize response: who it is, its capabilities, and how it signs
// in (authMethods).
func (a *Agent) Initialized() acp.InitializeResponse { return a.init }

// Conn is the ACP connection, for what the host does with the agent itself rather than its
// threads: signing it in to its model provider (authenticate, logout, auth status) and its
// providers. The host's, not the bridge's: credentials pass between the host and the agent.
// Session methods go through the Agent, which keeps their threads.
func (a *Agent) Conn() *acp.ClientSideConnection { return a.conn }

// Done is closed when the agent's stream ends (the agent exited or disconnected).
func (a *Agent) Done() <-chan struct{} { return a.conn.Done() }

// NewThread starts an ACP session with the app's tools (AG-UI tools, as a run brings them), so it
// has them from its start; its id is the thread id.
func (a *Agent) NewThread(ctx context.Context, o Open) (string, error) {
	s, err := a.newSession(ctx, o)
	if err != nil {
		return "", err
	}
	return string(s.id), nil
}

// Options are the config options a new thread would start with (ACP session/options, which makes
// no session), for a page to show before its first message makes the thread. ErrUnsupported when
// the agent has no session/options (sessionCapabilities.options).
func (a *Agent) Options(ctx context.Context) ([]acp.SessionConfigOption, error) {
	if a.caps.Options == nil {
		return nil, ErrUnsupported
	}
	r, err := a.conn.UnstableSessionOptions(ctx, acp.UnstableSessionOptionsRequest{Cwd: a.cwd(ctx), AdditionalDirectories: a.opts.AdditionalDirectories})
	return r.ConfigOptions, err
}

// newSession starts an ACP session that has the app's tools from the start (an agent may list
// them only once, at session/new).
func (a *Agent) newSession(ctx context.Context, o Open) (*session, error) {
	var s *session // known once the agent answers
	app, served, servers, host, err := a.app(context.WithoutCancel(ctx), "", func() *session { return s })
	if err != nil {
		return nil, err
	}
	if app != nil {
		if err := app.offer(o.Tools); err != nil {
			a.drop(append(served, app)...)
			return nil, err
		}
	}
	r, err := a.conn.NewSession(ctx, acp.NewSessionRequest{Cwd: a.cwd(ctx), McpServers: servers,
		AdditionalDirectories: a.opts.AdditionalDirectories, SystemPrompt: a.systemPrompt(host, o.System), ConfigOptions: a.initial(o.ConfigOptions)})
	if err != nil {
		a.drop(append(served, app)...)
		return nil, err
	}
	s = a.session(r.SessionId)
	s.loaded.Do(func() {
		s.mu.Lock()
		s.app, s.served = app, served
		s.mu.Unlock()
	})
	s.mu.Lock()
	s.system = a.instructed(o.System)
	if app != nil {
		s.tr.AppTools(app.name, app.names())
	}
	for _, p := range served {
		s.tr.ServedTools(p.name, p.servedUIs())
	}
	if s.tr.State().ConfigOptions == nil { // a config_option_update may have come first
		s.tr.Configure(r.ConfigOptions)
		s.stateChanged()
	}
	s.mu.Unlock()
	return s, nil
}

var (
	ErrUnknownThread = errors.New("unknown thread")
	ErrBusy          = errors.New("a run is in progress on this thread, or a page follows it")
	ErrTurn          = errors.New("the agent's turn is still going on: answer or cancel it first")
	ErrNoRun         = errors.New("no run on this thread")
	ErrBadInput      = errors.New("bad input")
	ErrUnsupported   = errors.New("the agent does not support this")
)

// Run starts an AG-UI run in the session the client's state names (sessionId, which every run's
// state carries), or in a new session: AG-UI clients pick their own thread ids. A new user
// message starts an ACP turn; resume entries and tool results answer the turn's open requests.
// The events replay from the run's start and follow it to its end, or until ctx (the reader's)
// ends. A reader leaving before the run ends stops it, as AG-UI clients stop a run (abortRun).
func (a *Agent) Run(ctx context.Context, in types.RunAgentInput) (iter.Seq[events.Event], error) {
	state, _ := in.State.(map[string]any)
	id, _ := state["sessionId"].(string)
	return a.run(ctx, id, in, true)
}

// RunThread is Run on a thread NewThread made (its id is the session's), for a client that
// rejoins runs: a reader leaving only detaches (AG-UI detachActiveRun); Connect rejoins the
// run, Abort stops it.
func (a *Agent) RunThread(ctx context.Context, threadID string, in types.RunAgentInput) (iter.Seq[events.Event], error) {
	if threadID == "" {
		return nil, fmt.Errorf("%w: a run needs a thread", ErrBadInput)
	}
	return a.run(ctx, threadID, in, false)
}

func (a *Agent) run(ctx context.Context, id string, in types.RunAgentInput, stopOnLeave bool) (iter.Seq[events.Event], error) {
	if in.ThreadID == "" || in.RunID == "" {
		return nil, fmt.Errorf("%w: a run needs a threadId and a runId", ErrBadInput)
	}
	if err := a.accepts(agui.Prompt(in).Prompt); err != nil {
		return nil, err
	}
	var s *session
	var err error
	if id == "" {
		s, err = a.newSession(ctx, Open{Tools: in.Tools})
	} else {
		s, err = a.live(ctx, id, Open{Tools: in.Tools})
	}
	if err != nil {
		return nil, err
	}
	r, err := s.start(ctx, in, s.promptOf(in))
	if err != nil {
		return nil, err
	}
	if stopOnLeave {
		context.AfterFunc(ctx, func() { s.left(r) })
	}
	return r.seq(ctx), nil
}

// accepts checks a prompt against what the agent takes (ACP: text and resource links always;
// images, audio and embedded resources only when the agent advertises them).
func (a *Agent) accepts(prompt []acp.ContentBlock) error {
	for _, b := range prompt {
		switch {
		case b.Image != nil && !a.takes.Image:
			return fmt.Errorf("%w: the agent does not take images", ErrBadInput)
		case b.Audio != nil && !a.takes.Audio:
			return fmt.Errorf("%w: the agent does not take audio", ErrBadInput)
		case b.Resource != nil && !a.takes.EmbeddedContext:
			return fmt.Errorf("%w: the agent does not take embedded resources", ErrBadInput)
		}
	}
	return nil
}

// Connect rejoins the thread's current run: its events from the start, following to its end.
func (a *Agent) Connect(ctx context.Context, threadID string) (iter.Seq[events.Event], error) {
	s := a.existing(threadID)
	if s == nil {
		return nil, ErrNoRun
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.last == nil {
		return nil, ErrNoRun
	}
	return s.last.seq(ctx), nil
}

// Abort cancels the thread's turn (ACP session/cancel), or only run runID's turn when given, so
// a late cancel cannot stop a newer turn. Requests waiting for the user are answered cancelled;
// the run ends when the agent's prompt returns. Reports whether there was a turn to cancel.
func (a *Agent) Abort(ctx context.Context, threadID, runID string) (bool, error) {
	s := a.existing(threadID)
	if s == nil {
		return false, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock() // held while sending, so a newer turn cannot start in between
	if !s.prompting || (runID != "" && (s.last == nil || s.last.id != runID)) {
		return false, nil
	}
	return true, s.cancel(ctx)
}

// Steer sends the run input's user message into the thread's running turn, at the agent's next
// step, over the agreed ACP steering extension (_session/steering, which the agent advertises in
// its initialize _meta). Reports whether the turn took it: not when no turn is running, and the
// message is then an ordinary run (the host-owned fallback, asked for in the request's _meta).
func (a *Agent) Steer(ctx context.Context, threadID string, in types.RunAgentInput) (bool, error) {
	if !a.steer {
		return false, ErrUnsupported
	}
	prompt := agui.Prompt(in)
	if len(prompt.Prompt) == 0 {
		return false, fmt.Errorf("%w: steering needs a user message", ErrBadInput)
	}
	if err := a.accepts(prompt.Prompt); err != nil {
		return false, err
	}
	s := a.existing(threadID)
	if s == nil {
		return false, nil // not live here: no turn is running
	}
	return s.steer(context.WithoutCancel(ctx), s.promptOf(in).Prompt) // once sent, its answer must be heard
}

// State follows a thread's AG-UI state, loading the thread the first time (with the app's tools): a STATE_SNAPSHOT of
// the state now, then a STATE_DELTA per top-level key that changes, until ctx ends. It is not a
// run: AG-UI carries state only inside runs, and harnesses also change it between turns (their
// commands right after the session starts, suggestions right after a turn ends).
func (a *Agent) State(ctx context.Context, id string, o Open) (iter.Seq[events.Event], error) {
	s, err := a.live(ctx, id, o)
	if err != nil {
		return nil, err
	}
	// It follows the thread (Close refuses it) from when it is first read, so a stream never read
	// holds nothing; a Close just before that ends it at once, and the page reconnects.
	return func(yield func(events.Event) bool) {
		s.mu.Lock()
		s.following++
		s.mu.Unlock()
		defer func() { s.mu.Lock(); s.following--; s.mu.Unlock() }()
		var sent map[string]json.RawMessage
		for {
			s.mu.Lock()
			state, wake, dropped := s.tr.Show(), s.stateWake, s.dropped
			s.mu.Unlock()
			if dropped { // the next request opens the thread again: a page follows it anew
				return
			}
			raw, _ := json.Marshal(state)
			var now map[string]json.RawMessage
			json.Unmarshal(raw, &now)
			if sent == nil {
				if !yield(events.NewStateSnapshotEvent(state)) {
					return
				}
			} else if ops := diff(sent, now); len(ops) > 0 && !yield(events.NewStateDeltaEvent(ops)) {
				return
			}
			sent = now
			select {
			case <-wake:
			case <-ctx.Done():
				return
			}
		}
	}, nil
}

// diff is the JSON patch from one state to the next, whole top-level values: a key that went
// away (an empty list, say) is removed.
func diff(from, to map[string]json.RawMessage) []events.JSONPatchOperation {
	var ops []events.JSONPatchOperation
	for k, v := range to {
		if !bytes.Equal(from[k], v) {
			ops = append(ops, events.JSONPatchOperation{Op: "add", Path: "/" + k, Value: v})
		}
	}
	for k := range from {
		if _, ok := to[k]; !ok {
			ops = append(ops, events.JSONPatchOperation{Op: "remove", Path: "/" + k})
		}
	}
	sort.Slice(ops, func(i, j int) bool { return ops[i].Path < ops[j].Path })
	return ops
}

// Thread is a thread as a client restores it: the transcript, whether it has a run to rejoin
// (a turn in progress, also while it waits for the user, but not while it waits only on frontend
// calls) with that run, which Connect replays, and the state.
type Thread struct {
	ID       string         `json:"id"`
	Messages []agui.Message `json:"messages"`
	Running  bool           `json:"running"`
	RunID    *string        `json:"runId"`
	State    agui.State     `json:"state"`
}

// Thread returns a thread, loading it from the harness (session/load) the first time, with the
// app's tools.
func (a *Agent) Thread(ctx context.Context, id string, o Open) (Thread, error) {
	s, err := a.live(ctx, id, o)
	if err != nil {
		return Thread{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// Running is a run the client rejoins. A turn that waits only on frontend calls has none: its
	// run finished, and a client that rejoined it would be shown the calls again and run them
	// (react-ag-ui runs every frontend call it is shown without a result), though the page before it
	// may have run them already. It gets the history with the calls unanswered, as CopilotKit
	// restores a thread without running its tools (run-handler.ts, toolExecutionMode "restore").
	t := Thread{ID: id, Messages: append([]agui.Message{}, s.messages...), Running: s.prompting && !s.tr.AwaitsCalls(), State: s.tr.Show()}
	if s.last != nil {
		if t.Running {
			t.RunID = &s.last.id
		} else {
			t.Messages = agui.Fold(t.Messages, s.last.events)
		}
	}
	return t, nil
}

// Running is whether a turn is in progress in a thread live here.
func (a *Agent) Running(id string) bool {
	s := a.existing(id)
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.prompting
}

// Summary is a thread in the list.
type Summary struct {
	ID        string  `json:"id"`
	Title     string  `json:"title,omitempty"` // the harness's title, if any
	Running   bool    `json:"running"`
	UpdatedAt float64 `json:"updatedAt"` // seconds since the epoch
}

// Threads lists the harness's sessions in this agent's cwd (session/list, every page), newest first.
func (a *Agent) Threads(ctx context.Context) ([]Summary, error) {
	return a.threads(ctx, nil)
}

// ThreadsByID returns the threads from [Agent.Threads] whose IDs are in ids, newest first.
// It requests pages of ACP session/list until it finds every ID or runs out of pages.
// An empty slice needs no request. A missing ID requires every page.
func (a *Agent) ThreadsByID(ctx context.Context, ids []string) ([]Summary, error) {
	want := make(map[string]bool, len(ids))
	for _, id := range ids {
		want[id] = true
	}
	return a.threads(ctx, want)
}

// want holds the IDs still to find, or is nil for all threads.
func (a *Agent) threads(ctx context.Context, want map[string]bool) ([]Summary, error) {
	if a.caps.List == nil { // the agent lists no sessions (ACP sessionCapabilities.list)
		return []Summary{}, nil
	}
	out := []Summary{}
	var cursor *string
	seen := map[string]bool{}
	for want == nil || len(want) > 0 {
		cwd := a.cwd(ctx)
		r, err := a.conn.ListSessions(ctx, acp.ListSessionsRequest{Cwd: &cwd, Cursor: cursor})
		if err != nil {
			return nil, err
		}
		for _, info := range r.Sessions {
			id := string(info.SessionId)
			if want != nil && !want[id] {
				continue
			}
			delete(want, id)
			out = append(out, summary(info))
		}
		if cursor = r.NextCursor; cursor == nil || *cursor == "" {
			break
		}
		if seen[*cursor] {
			return nil, fmt.Errorf("session/list returned cursor %q again", *cursor)
		}
		seen[*cursor] = true
	}
	for i := range out {
		out[i].Running = a.Running(out[i].ID)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].UpdatedAt > out[j].UpdatedAt })
	return out, nil
}

func summary(info acp.SessionInfo) Summary {
	sum := Summary{ID: string(info.SessionId)}
	if info.Title != nil {
		sum.Title = *info.Title
	}
	if info.UpdatedAt != nil {
		if t, err := time.Parse(time.RFC3339, *info.UpdatedAt); err == nil {
			sum.UpdatedAt = float64(t.UnixMilli()) / 1000
		}
	}
	return sum
}

// Rename sets a thread's title (ACP session/set_title).
func (a *Agent) Rename(ctx context.Context, id, title string) error {
	if a.caps.Title == nil {
		return ErrUnsupported
	}
	_, err := a.conn.UnstableSetSessionTitle(ctx, acp.UnstableSetSessionTitleRequest{SessionId: acp.SessionId(id), Title: title})
	return refused(err)
}

// Delete deletes a thread in the harness (ACP session/delete).
func (a *Agent) Delete(ctx context.Context, id string) error {
	if a.caps.Delete == nil {
		return ErrUnsupported
	}
	if err := a.release(id, false); err != nil {
		return err
	}
	_, err := a.conn.DeleteSession(ctx, acp.DeleteSessionRequest{SessionId: acp.SessionId(id)})
	return refused(err)
}

// Fork starts a thread with a copy of thread id's conversation (ACP session/fork) and returns its
// id. It opens like any thread: its history replays when first used.
func (a *Agent) Fork(ctx context.Context, id string) (string, error) {
	if !a.forks() {
		return "", ErrUnsupported
	}
	r, err := a.conn.UnstableForkSession(ctx, acp.UnstableForkSessionRequest{SessionId: acp.SessionId(id), Cwd: a.cwd(ctx),
		McpServers: a.opts.MCPServers, AdditionalDirectories: a.opts.AdditionalDirectories, SystemPrompt: a.opts.SystemPrompt})
	return string(r.SessionId), refused(err)
}

// forks is whether the agent forks sessions (ACP sessionCapabilities.fork); a fork opens by loading
// it (loadSession).
func (a *Agent) forks() bool { return a.caps.Fork != nil && a.load }

// Capabilities is what the agent declares about itself to the page, in AG-UI's AgentCapabilities
// shape (spec draft, basic/capabilities). No standard group covers thread operations, so they are
// in `custom`, "the escape hatch for capabilities that fit no standard group"; each is stated,
// false too, as an omitted field "means undeclared, not unsupported".
type Capabilities struct {
	Custom struct {
		Fork   bool `json:"fork"`   // Fork works (POST /threads/{id}/fork): the page offers it
		Rename bool `json:"rename"` // Rename works (POST /threads/{id}/title, ACP session/set_title)
	} `json:"custom"`
}

// Capabilities returns the agent's declaration (AG-UI's AgentCapabilities).
func (a *Agent) Capabilities() Capabilities {
	var c Capabilities
	c.Custom.Fork = a.forks()
	c.Custom.Rename = a.caps.Title != nil
	return c
}

// refused marks the agent's answer that it has no such session as an unknown thread: ACP's
// -32002, "Resource not found: A given resource, such as a session or file, was not found" ("A
// session that does not exist gets '-32002'"). Its other errors (internal, authentication
// required, invalid params...) are the agent's failures and pass as they are.
func refused(err error) error {
	var e *acp.RequestError
	if errors.As(err, &e) && e.Code == resourceNotFound {
		return errors.Join(ErrUnknownThread, err)
	}
	return err
}

// resourceNotFound is ACP's error code for a session (or file) that does not exist.
const resourceNotFound = -32002

// Close ends a live thread here and, when the agent supports it, in the agent (ACP
// session/close), freeing what it holds; a later use loads it again. For the host to call (an
// idle thread, a user who left), not while a turn is in progress. A thread not live here has
// nothing open to close (ACP closes an active session), so the agent isn't asked: a host can
// call Close on every thread it lists.
func (a *Agent) Close(ctx context.Context, id string) error {
	if a.existing(id) == nil {
		return nil
	}
	if err := a.release(id, true); err != nil {
		return err
	}
	if a.caps.Close == nil {
		return nil
	}
	_, err := a.conn.CloseSession(ctx, acp.CloseSessionRequest{SessionId: acp.SessionId(id)})
	return err
}

// opener opens a session the agent keeps with session/load, which replays its history (a thread
// shows it); an agent without load cannot reopen threads.
func (a *Agent) opener(id acp.SessionId, servers []acp.McpServer, system *acp.SystemPrompt) func(context.Context) ([]acp.SessionConfigOption, error) {
	return func(ctx context.Context) ([]acp.SessionConfigOption, error) {
		if !a.load {
			return nil, ErrUnsupported
		}
		r, err := a.conn.LoadSession(ctx, acp.LoadSessionRequest{SessionId: id, Cwd: a.cwd(ctx), McpServers: servers,
			AdditionalDirectories: a.opts.AdditionalDirectories, SystemPrompt: system})
		return r.ConfigOptions, err
	}
}

// release drops a live session, unless a turn is in progress on it, or, unless forced (a delete),
// a page follows its state; a load in progress first finishes (else it would open the session
// again after a close). Its state streams end.
func (a *Agent) release(id string, inUse bool) error {
	if s := a.existing(id); s != nil {
		s.loaded.Do(func() {}) // waits for a load in progress; not under a.mu, which a load takes
	}
	a.mu.Lock()
	s := a.sessions[acp.SessionId(id)]
	if s != nil {
		s.mu.Lock()
		busy := s.prompting || inUse && s.following > 0
		if !busy {
			s.dropped = true
			s.stateChanged()
		}
		s.mu.Unlock()
		if busy {
			a.mu.Unlock()
			return ErrBusy
		}
		delete(a.sessions, s.id)
	}
	a.mu.Unlock()
	if s != nil {
		a.drop(append(s.served, s.app)...)
	}
	return nil
}

// live returns the session, loading it from the harness the first time with the app's tools
// (AG-UI tools, as the request that opens the thread brings them): an agent takes a session's MCP
// tools as it opens; a change later reaches it in its own time (tools/list_changed).
func (a *Agent) live(ctx context.Context, id string, o Open) (*session, error) {
	s := a.session(acp.SessionId(id))
	// The load outlives the request that triggered it: other callers wait for the same load.
	s.loaded.Do(func() {
		app, served, servers, host, err := a.app(context.WithoutCancel(ctx), id, func() *session { return s })
		if s.loadErr = err; err != nil {
			return
		}
		s.mu.Lock()
		s.app, s.served = app, served
		s.mu.Unlock()
		if s.loadErr = s.offer(o.Tools); s.loadErr != nil {
			return
		}
		s.mu.Lock()
		s.system = a.instructed(o.System)
		s.mu.Unlock()
		s.loadErr = s.load(context.WithoutCancel(ctx), a.opener(s.id, servers, a.systemPrompt(host, o.System)))
	})
	if s.loadErr != nil {
		a.drop(append(s.served, s.app)...)
		a.mu.Lock()
		if a.sessions[s.id] == s {
			delete(a.sessions, s.id) // a later call may try again
		}
		a.mu.Unlock()
		return nil, s.loadErr
	}
	return s, nil
}

// Open is what the page brings when it opens a thread (creates or first loads its session): its
// tools (AG-UI tools) and its instructions (assistant-ui's model context system text). An agent
// takes both when a session opens: the tools as MCP tools, the instructions as the session's
// system prompt (ACP systemPrompt).
type Open struct {
	Tools  []types.Tool
	System string
	// ConfigOptions are a new thread's options as the page showed them (Options), with the user's
	// picks: its session starts with their values (ACP session/new configOptions), when the agent
	// takes them (sessionCapabilities.options).
	ConfigOptions []acp.SessionConfigOption
}

// initial is options as ACP's initial values for a new session: none when the agent doesn't take
// them (ACP: clients MUST only send them when it advertises sessionCapabilities.options).
func (a *Agent) initial(options []acp.SessionConfigOption) []acp.InitialSessionConfigOption {
	if a.caps.Options == nil {
		return nil
	}
	var out []acp.InitialSessionConfigOption
	for _, o := range options {
		switch {
		case o.Select != nil:
			out = append(out, acp.InitialSessionConfigOption{ValueId: &acp.InitialSessionConfigOptionValueId{ConfigId: o.Select.Id, Value: o.Select.CurrentValue}})
		case o.Boolean != nil:
			out = append(out, acp.InitialSessionConfigOption{Boolean: &acp.InitialSessionConfigOptionBoolean{ConfigId: o.Boolean.Id, Type: "boolean", Value: o.Boolean.CurrentValue}})
		}
	}
	return out
}

// instructed is the page's instructions as a session gets them in its system prompt: "" when there
// are none or the agent takes no system prompt.
func (a *Agent) instructed(system string) string {
	if a.caps.SystemPrompt == nil {
		return ""
	}
	return system
}

// cwd is the working directory for the request ctx comes with (Options.CwdFor), else Options.Cwd.
func (a *Agent) cwd(ctx context.Context) string {
	if a.opts.CwdFor != nil {
		if d := a.opts.CwdFor(ctx); d != "" {
			return d
		}
	}
	return a.opts.Cwd
}

// acceptsPrompt refuses a system prompt the agent does not take (ACP sessionCapabilities.systemPrompt, and
// its override mode).
func (a *Agent) acceptsPrompt(p *acp.SystemPrompt) error {
	if p != nil && (a.caps.SystemPrompt == nil ||
		p.Mode == acp.SystemPromptModeOverride && (a.caps.SystemPrompt.Mode == nil || a.caps.SystemPrompt.Mode.Override == nil)) {
		return errors.Join(ErrUnsupported, errors.New("a system prompt in mode "+string(p.Mode)))
	}
	return nil
}

// systemPrompt is a session's ACP system prompt: the host's (host: the session's, else
// Options.SystemPrompt), then the page's instructions (in the host's mode, else appended to the
// agent's own).
func (a *Agent) systemPrompt(host *acp.SystemPrompt, system string) *acp.SystemPrompt {
	if host == nil {
		host = a.opts.SystemPrompt
	}
	if a.instructed(system) == "" {
		return host
	}
	p := acp.SystemPrompt{Mode: acp.SystemPromptModeAppend}
	if h := host; h != nil {
		p.Mode, p.Content = h.Mode, slices.Clip(h.Content)
	}
	p.Content = append(p.Content, acp.TextBlock(system))
	return &p
}

// app asks the host for the session (Options.Open), and makes its app tools server and its own
// servers when the agent can reach them. It returns them with the MCP servers to give the session
// and the host's system prompt for it. session resolves the session when the agent calls a tool.
func (a *Agent) app(ctx context.Context, sessionID string, session func() *session) (*appTools, []*appTools, []acp.McpServer, *acp.SystemPrompt, error) {
	var host Session
	if a.opts.Open != nil {
		var err error
		if host, err = a.opts.Open(ctx, sessionID); err == nil {
			err = a.acceptsPrompt(host.SystemPrompt)
		}
		if err != nil {
			for _, cs := range host.Servers {
				cs.Close()
			}
			return nil, nil, nil, nil, err
		}
	}
	if !a.acp {
		for _, cs := range host.Servers { // the agent cannot reach them: their calls name their session over ACP
			cs.Close()
		}
		// An agent that reaches MCP servers over HTTP gets the app's tools there.
		if !a.init.AgentCapabilities.McpCapabilities.Http || a.opts.AppTools == nil {
			return nil, nil, a.opts.MCPServers, host.SystemPrompt, nil
		}
	}
	servers := slices.Clip(a.opts.MCPServers)
	var app *appTools
	if a.opts.AppTools != nil {
		var err error
		app, err = newAppTools(a.mint(), a.opts.AppTools, "", a.conn, func(ctx context.Context, r *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			agentID, _ := r.Params.Meta[toolCallKey].(string)
			return session().appTool(ctx, r.Params.Name, json.RawMessage(r.Params.Arguments), agentID), nil
		})
		if err != nil { // in memory: cannot fail
			panic(err)
		}
		a.add(app)
		if !a.acp {
			s, err := a.web.add(app)
			if err != nil {
				a.drop(app)
				return nil, nil, nil, nil, err
			}
			return app, nil, append(servers, s), host.SystemPrompt, nil
		}
		servers = append(servers, app.server())
	}
	upstreams := host.Servers
	var err error
	var served []*appTools
	for _, name := range slices.Sorted(maps.Keys(upstreams)) {
		if err != nil {
			upstreams[name].Close()
			continue
		}
		var p *appTools
		if p, err = newServed(ctx, a.mint(), name, upstreams[name], a.conn, session); err == nil {
			a.add(p)
			served = append(served, p)
			servers = append(servers, p.server())
		}
	}
	if err != nil {
		a.drop(append(served, app)...)
		return nil, nil, nil, nil, err
	}
	return app, served, servers, host.SystemPrompt, nil
}

// mint is a new id for a server on the connection (ACP: never reused).
func (a *Agent) mint() acp.McpServerAcpId {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.appIDs++
	return acp.McpServerAcpId(fmt.Sprintf("app-%d", a.appIDs))
}

// add makes a server reachable by the agent's MCP messages.
func (a *Agent) add(p *appTools) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.apps[p.id] = p
}

// drop closes a session's servers (nil ones are skipped).
func (a *Agent) drop(apps ...*appTools) {
	a.mu.Lock()
	for _, p := range apps {
		if p != nil {
			delete(a.apps, p.id)
		}
	}
	a.mu.Unlock()
	for _, p := range apps {
		if p != nil {
			p.close()
		}
	}
}

// Server is a live thread's own MCP server by its name (a Session.Servers key: an MCP App's
// serverId), for what the page's MCP Apps ask of it, with its tools as it last listed them. No
// name is the thread's only server (assistant-ui's MCP Apps: a part without a serverId, such as
// one restored from history, goes to the route's single server); with more than one, it is
// refused.
func (a *Agent) Server(threadID, name string) (*mcp.ClientSession, []*mcp.Tool, error) {
	s := a.existing(threadID)
	if s == nil {
		return nil, nil, ErrUnknownThread
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if name == "" && len(s.served) == 1 {
		return s.served[0].upstream, s.served[0].listed(), nil
	}
	if name == "" {
		return nil, nil, fmt.Errorf("%w: this thread has %d MCP servers: a serverId is needed", ErrBadInput, len(s.served))
	}
	for _, p := range s.served {
		if p.name == name {
			return p.upstream, p.listed(), nil
		}
	}
	return nil, nil, fmt.Errorf("%w: no MCP server %q on this thread", ErrBadInput, name)
}

func (a *Agent) existing(id string) *session {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.sessions[acp.SessionId(id)]
}

// session returns the live session with this id, creating it. Callbacks create too: the agent's
// first update for a new session can arrive just before NewThread registers it. A session the
// host never created or loaded cannot be run: its first use loads it, which fails.
// Sessions stay until the host closes them (Close) or the Agent ends.
func (a *Agent) session(id acp.SessionId) *session {
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.sessions[id]
	if s == nil {
		s = &session{id: id, conn: a.conn, tr: agui.New(id), asked: map[string]chan agui.Answer{}, stateWake: make(chan struct{})}
		a.sessions[id] = s
	}
	return s
}

// client answers the agent, routing by session. Capabilities we don't advertise (files,
// terminals, URL elicitation) are refused.
type client struct{ a *Agent }

func (c client) SessionUpdate(_ context.Context, n acp.SessionNotification) error {
	if u := n.Update.SubagentUpdate; u != nil { // announced before any of the child's traffic (ACP)
		c.a.mu.Lock()
		if c.a.parents == nil {
			c.a.parents = map[acp.SessionId]acp.SessionId{}
		}
		c.a.parents[u.SessionId] = n.SessionId
		c.a.mu.Unlock()
	}
	c.a.thread(n.SessionId).update(n)
	return nil
}

// thread is the live session whose thread shows session id's work: its own, or, for a child
// session, its parent's.
func (a *Agent) thread(id acp.SessionId) *session {
	a.mu.Lock()
	for a.parents[id] != "" {
		id = a.parents[id]
	}
	a.mu.Unlock()
	return a.session(id)
}

func (c client) RequestPermission(ctx context.Context, r acp.RequestPermissionRequest) (acp.RequestPermissionResponse, error) {
	return c.a.thread(r.SessionId).permission(ctx, r), nil
}

func (c client) CreateElicitation(ctx context.Context, r acp.CreateElicitationRequest) (acp.CreateElicitationResponse, error) {
	switch {
	case r.Form != nil && r.Form.Session != nil:
		s := c.a.thread(r.Form.Session.SessionId)
		return s.elicitation(ctx, func() (string, []events.Event) { return s.tr.Elicitation(*r.Form) }), nil
	case r.Url != nil && r.Url.Session != nil:
		s := c.a.thread(r.Url.Session.SessionId)
		return s.elicitation(ctx, func() (string, []events.Event) { return s.tr.URLElicitation(*r.Url) }), nil
	case r.Url != nil && r.Url.Request != nil, r.Form != nil && r.Form.Request != nil: // during authenticate: Codex's device code, pi-acp's code to paste
		return c.a.requestElicitation(ctx, r)
	}
	// A form outside a session has no thread to ask the user in.
	return acp.CreateElicitationResponse{}, acp.NewMethodNotFound("elicitation/create outside a session")
}

// UnstableMessageMcp passes the agent's request to a session's app tools server.
func (c client) UnstableMessageMcp(ctx context.Context, r acp.UnstableMessageMcpRequest) (acp.UnstableMessageMcpResponse, error) {
	toolCallID := c.a.attr.take(r) // taken first, so a refused request leaves none behind
	c.a.mu.Lock()
	app := c.a.apps[r.ServerId]
	c.a.mu.Unlock()
	if app == nil {
		return acp.UnstableMessageMcpResponse{}, acp.NewInvalidParams(map[string]any{"serverId": r.ServerId})
	}
	return app.handle(ctx, r, toolCallID)
}

func (client) CompleteElicitation(context.Context, acp.CompleteElicitationNotification) error {
	return nil
}

func (c client) ReadTextFile(ctx context.Context, r acp.ReadTextFileRequest) (acp.ReadTextFileResponse, error) {
	if c.a.opts.Files == nil {
		return acp.ReadTextFileResponse{}, acp.NewMethodNotFound("fs/read_text_file")
	}
	return c.a.opts.Files.ReadTextFile(ctx, r)
}

func (c client) WriteTextFile(ctx context.Context, r acp.WriteTextFileRequest) (acp.WriteTextFileResponse, error) {
	if c.a.opts.Files == nil {
		return acp.WriteTextFileResponse{}, acp.NewMethodNotFound("fs/write_text_file")
	}
	return c.a.opts.Files.WriteTextFile(ctx, r)
}

func (c client) CreateTerminal(ctx context.Context, r acp.CreateTerminalRequest) (acp.CreateTerminalResponse, error) {
	if c.a.opts.Terminals == nil {
		return acp.CreateTerminalResponse{}, acp.NewMethodNotFound("terminal/create")
	}
	return c.a.opts.Terminals.CreateTerminal(ctx, r)
}

func (c client) KillTerminal(ctx context.Context, r acp.KillTerminalRequest) (acp.KillTerminalResponse, error) {
	if c.a.opts.Terminals == nil {
		return acp.KillTerminalResponse{}, acp.NewMethodNotFound("terminal/kill")
	}
	return c.a.opts.Terminals.KillTerminal(ctx, r)
}

func (c client) TerminalOutput(ctx context.Context, r acp.TerminalOutputRequest) (acp.TerminalOutputResponse, error) {
	if c.a.opts.Terminals == nil {
		return acp.TerminalOutputResponse{}, acp.NewMethodNotFound("terminal/output")
	}
	return c.a.opts.Terminals.TerminalOutput(ctx, r)
}

func (c client) ReleaseTerminal(ctx context.Context, r acp.ReleaseTerminalRequest) (acp.ReleaseTerminalResponse, error) {
	if c.a.opts.Terminals == nil {
		return acp.ReleaseTerminalResponse{}, acp.NewMethodNotFound("terminal/release")
	}
	return c.a.opts.Terminals.ReleaseTerminal(ctx, r)
}

func (c client) WaitForTerminalExit(ctx context.Context, r acp.WaitForTerminalExitRequest) (acp.WaitForTerminalExitResponse, error) {
	if c.a.opts.Terminals == nil {
		return acp.WaitForTerminalExitResponse{}, acp.NewMethodNotFound("terminal/wait_for_exit")
	}
	return c.a.opts.Terminals.WaitForTerminalExit(ctx, r)
}
