package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"iter"
	"log/slog"
	"slices"
	"strings"
	"sync"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/internal/agui"
)

// session is one live ACP session (thread): its translator, its turn, and its current run.
// One ACP turn can span several AG-UI runs: a run ends on an interrupt, the next resumes it.
type session struct {
	id   acp.SessionId
	conn *acp.ClientSideConnection
	app  *appTools // nil if the agent cannot reach app tools
	// served are the session's own MCP servers (Session.Servers), served to the agent.
	served []*appTools
	// system is the page's instructions the session has in its system prompt (Open.System), "" if
	// none: a run's AG-UI context repeats them, and the prompt leaves them out.
	system string

	loaded  sync.Once // the session is live: created here, or loaded from the harness
	loadErr error

	mu        sync.Mutex // orders the translator's input: updates, run start, run end
	tr        *agui.Translator
	messages  []agui.Message // the transcript before the last run
	last      *run
	prompting bool                        // an ACP turn is in progress
	turnEnded chan struct{}               // closed when that turn's prompt returns
	answers   []agui.Message              // the client's answers to a turn being cancelled, not yet in messages
	cancelled bool                        // Abort came before the prompt was sent
	sent      bool                        // the turn's prompt is sent: an Abort now is session/cancel
	asked     map[string]chan agui.Answer // agent requests waiting, by interrupt id
	stateWake chan struct{}               // closed and replaced when the state may have changed
	following int                         // state streams following it (a page that shows it)
	dropped   bool                        // no longer live (closed or deleted): its state streams end
	steering  int                         // steer requests the agent hasn't answered
	held      []acp.SessionNotification   // updates that came meanwhile
	restate   bool                        // the history grew after a run closed: the next run restates it
}

// stateChanged wakes the state's readers (State). Called with s.mu held.
func (s *session) stateChanged() {
	close(s.stateWake)
	s.stateWake = make(chan struct{})
}

// emit sends translator output to the open run, and ends the run when the translator did.
// A user message in a run (a steered one) also comes as the conversation (MESSAGES_SNAPSHOT,
// the client's messages replaced with the bridge's): clients may take a run's text messages as
// the assistant's (react-ag-ui drops TEXT_MESSAGE_START's role). Called with s.mu held.
func (s *session) emit(out []events.Event) {
	if s.last == nil {
		return
	}
	s.last.mu.Lock()
	finished := s.last.done
	s.last.mu.Unlock()
	if finished && len(out) > 0 { // e.g. a turn that ended while its run waited for the user: AG-UI sends nothing
		// after a run's RUN_FINISHED, so what came after is the thread's history only
		s.fold()
		s.messages = agui.Fold(s.messages, out)
		s.restate = true
		return
	}
	if !s.last.history && slices.ContainsFunc(out, func(e events.Event) bool {
		start, ok := e.(*events.TextMessageStartEvent)
		return ok && start.Role != nil && *start.Role == "user"
	}) {
		s.last.mu.Lock()
		run := append(slices.Clone(s.last.events), out...)
		s.last.mu.Unlock()
		snap := restated(agui.Fold(s.messages, run))
		end := len(out) // inside the run: before an event that ends it
		switch out[end-1].(type) {
		case *events.RunFinishedEvent, *events.RunErrorEvent:
			end--
		}
		out = slices.Insert(out, end, snap...)
	}
	s.last.emit(out, !s.tr.Running())
}

// restated is the transcript as AG-UI restates it, MESSAGES_SNAPSHOT, then each MCP app's activity
// again: AG-UI's ToolMessage has no field for the app a call shows, so a client gets it from its
// mcp-apps activity, as it did live (react-ag-ui's snapshot import passes over activities).
func restated(transcript []agui.Message) []events.Event {
	out := []events.Event{events.NewMessagesSnapshotEvent(snapshot(transcript))}
	for _, m := range transcript {
		if content, ok := m["content"].(map[string]any); ok && m["role"] == "activity" && m["activityType"] == "mcp-apps" {
			out = append(out, events.NewActivitySnapshotEvent(fmt.Sprint(m["id"]), "mcp-apps", content))
		}
	}
	return out
}

// snapshot is the transcript as AG-UI messages, normalized for AG-UI's MessagesSnapshotEvent
// validation: a client's tool message may omit content (a failed call carrying only error) or
// carry content parts (an image screenshot, kept intact in the transcript for thread restore),
// whereas AG-UI's Go SDK requires string content for tool, developer, system and reasoning
// messages, string or input content parts for user messages, and a map for activities.
func snapshot(transcript []agui.Message) []events.Message {
	var out []events.Message
	raw, _ := json.Marshal(transcript)
	json.Unmarshal(raw, &out)
	for i := range out {
		m := &out[i]
		switch m.Role {
		case types.RoleTool, types.RoleDeveloper, types.RoleSystem, types.RoleReasoning:
			if _, ok := m.ContentString(); !ok {
				m.Content = contentString(m.Content)
			}
		case types.RoleUser:
			if _, ok := m.ContentString(); !ok {
				if _, ok := m.ContentInputContents(); !ok {
					m.Content = contentString(m.Content)
				}
			}
		case types.RoleAssistant:
			if m.Content != nil {
				if _, ok := m.ContentString(); !ok {
					m.Content = contentString(m.Content)
				}
			}
		case types.RoleActivity:
			if _, ok := m.ContentActivity(); !ok {
				m.Content = map[string]any{}
			}
		}
	}
	return out
}

// contentString encodes missing or non-string message content as a string for MESSAGES_SNAPSHOT:
// nil becomes "", other values their JSON encoding.
func contentString(v any) string {
	if v == nil {
		return ""
	}
	if b, err := json.Marshal(v); err == nil {
		return string(b)
	}
	return fmt.Sprint(v)
}

// start begins a run: it answers the requests the input resumes, and prompts if it brings a
// new user message.
func (s *session) start(ctx context.Context, in types.RunAgentInput, prompt acp.PromptRequest) (*run, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.drain()
	if s.tr.Running() {
		return nil, ErrBusy
	}
	if s.prompting && len(prompt.Prompt) > 0 {
		// A message that comes with an answer to every open call continues the thread (AG-UI 1.0,
		// Frontend tools; react-ag-ui answers the pending calls with an error when the user sends
		// one). The turn is cancelled before the message is prompted, as Zed starts a turn
		// (acp_thread.rs, run_turn). The agent may take the cancel before the answers, so only the
		// history is sure to have them: it takes them when the run they answer is folded, whether
		// or not this request lasts until the turn ends.
		answers := s.tr.Answered(in.Messages)
		if len(answers) == 0 {
			return nil, ErrTurn
		}
		for _, m := range in.Messages {
			if a, ok := answers[m.ToolCallID]; ok && m.Role == types.RoleTool {
				if ch := s.asked[m.ToolCallID]; ch != nil {
					ch <- a
					delete(s.asked, m.ToolCallID)
				}
				s.answers = append(s.answers, message(m))
				delete(answers, m.ToolCallID) // a repeated tool message is not a second answer
			}
		}
		ended := s.turnEnded
		if err := s.cancel(context.WithoutCancel(ctx)); err != nil { // the cancel goes even if the client has left
			return nil, err
		}
		s.mu.Unlock()
		select {
		case <-ended:
			s.mu.Lock()
		case <-ctx.Done():
			s.mu.Lock()
			return nil, ctx.Err()
		}
		if s.prompting || s.tr.Running() { // another run began meanwhile
			return nil, ErrBusy
		}
	}
	if err := s.offer(in.Tools); err != nil {
		return nil, err
	}
	s.fold()
	if !s.prompting { // a new turn; one this run resumes keeps its own, so Stop still reaches the agent
		s.cancelled, s.sent = false, false
	}
	if len(prompt.Prompt) > 0 {
		s.messages = append(s.messages, message(in.Messages[len(in.Messages)-1]))
	}
	r := &run{id: in.RunID, wake: make(chan struct{})}
	s.last = r
	changes := s.tr.ConfigChanges(in) // before Start shows the client the current options
	out, answers := s.tr.Start(in)
	for _, m := range in.Messages { // the client's results are in no event: the transcript keeps them as sent
		if a, ok := answers[m.ToolCallID]; ok && m.Role == types.RoleTool && a.Tool != nil {
			s.messages = append(s.messages, message(m))
		}
	}
	if s.restate { // what came after the last run closed, which the client has not seen: AG-UI
		// restates history as MESSAGES_SNAPSHOT, which reconciles by id
		out = slices.Insert(out, 2, restated(s.messages)...)
		s.restate = false
	}
	s.emit(out)                   // after the results: a snapshot it carries has them
	for _, e := range in.Resume { // AG-UI: a resume entry the agent did not raise (or no longer
		// has: the turn ended meanwhile) is passed over with a warning, not failed
		if _, ok := answers[e.InterruptID]; !ok {
			slog.Warn("harness-ui: a resume names a request that is not open", "thread", in.ThreadID, "interrupt", e.InterruptID)
		}
	}
	answer := func() { // the caller holds s.mu
		for id, a := range answers {
			if ch := s.asked[id]; ch != nil {
				ch <- a
				delete(s.asked, id)
			}
		}
	}
	switch {
	case s.prompting && len(changes) > 0:
		// The turn goes on, and the user changed an option while it waited on them: ACP lets a client
		// set one "at any point during a session, whether the Agent is idle or generating a response"
		// (Session Config Options). It goes before their answers, which it may bear on (a permission
		// mode). A change the agent refuses leaves its own value shown; the answers go all the same.
		go func() {
			if err := s.configure(changes); err != nil {
				slog.Warn("harness-ui: a config option changed during a turn was not set", "thread", in.ThreadID, "err", err)
			}
			s.mu.Lock()
			answer()
			s.mu.Unlock()
		}()
		return r, nil
	}
	answer()
	switch {
	case s.prompting:
		// the turn goes on; its prompt ends the run
	case len(prompt.Prompt) > 0 || len(changes) > 0:
		s.prompting = true
		s.turnEnded = make(chan struct{})
		go s.prompt(changes, prompt)
	default: // nothing new to send: the run only shows the session's state
		s.emit(s.tr.Finish(acp.PromptResponse{StopReason: acp.StopReasonEndTurn}))
	}
	return r, nil
}

// steer sends a message into the running turn (_session/steering, with the host-owned idle
// fallback) and reports whether the turn took it. Until the agent answers, its updates are held,
// not handled (handling must not wait: the SDK answers only after the updates before the answer):
// a taken message then goes into the run where the user sent it, before them.
func (s *session) steer(ctx context.Context, prompt []acp.ContentBlock) (bool, error) {
	s.mu.Lock()
	s.steering++
	s.mu.Unlock()
	raw, err := s.conn.CallExtension(ctx, "_session/steering", map[string]any{
		"sessionId": s.id,
		"prompt":    prompt,
		"_meta":     map[string]any{"steering": map[string]any{"idleBehavior": "promptRequired"}},
	})
	var res struct{ Outcome string }
	if err == nil {
		err = json.Unmarshal(raw, &res)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	steered := err == nil && res.Outcome == "injected"
	s.answered(prompt, steered)
	return steered, err
}

// answered handles a steer's answer: a taken message goes into the run, then the held updates.
// An agent may echo the message (a user_message_chunk) before it answers: the run has it once,
// as the bridge's (dsh-acp echoes it, claude-agent-acp doesn't; #91). Called with s.mu held.
func (s *session) answered(prompt []acp.ContentBlock, steered bool) {
	if steered && s.prompting { // else the turn ended as it took it: only the agent's history has it
		s.held = slices.DeleteFunc(s.held, func(n acp.SessionNotification) bool { return n.Update.UserMessageChunk != nil })
		s.emit(s.tr.Steered(prompt))
	}
	if s.steering--; s.steering == 0 {
		s.drain()
	}
}

// drain handles the updates held while a steer was unanswered, in order: when it is answered, and
// before anything else reaches the translator meanwhile (a run start, an agent request, the turn's
// end), which the agent sent after them. Called with s.mu held.
func (s *session) drain() {
	for _, n := range s.held {
		s.emit(s.tr.Update(n))
	}
	if s.held != nil {
		s.held = nil
		s.stateChanged()
	}
}

// cancel cancels the turn (ACP session/cancel): requests waiting for the user are answered
// cancelled, and the turn's prompt ends its run. Called with s.mu held, while prompting.
func (s *session) cancel(ctx context.Context) error {
	s.cancelled = true // the prompt, if not sent yet, is not sent
	s.dismiss()
	if !s.sent { // ACP: a cancel before the prompt would be passed over
		return nil
	}
	return s.conn.Cancel(ctx, acp.CancelNotification{SessionId: s.id})
}

// left cancels the turn of run r, if its reader left before r ended: in AG-UI a client stops a
// run by leaving it. A run that ended (also on an interrupt) leaves its turn alone.
func (s *session) left(r *run) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r.mu.Lock()
	done := r.done
	r.mu.Unlock()
	if s.last == r && !done && s.prompting {
		s.cancel(context.Background())
	}
}

// prompt runs an ACP turn and ends it.
func (s *session) prompt(changes []agui.ConfigChange, prompt acp.PromptRequest) {
	res, err := s.turn(changes, prompt)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.drain() // the turn's last updates come before its end
	s.prompting = false
	close(s.turnEnded)
	s.dismiss() // the turn is over: requests still waiting are moot
	if err != nil {
		s.emit(s.tr.Fail(err))
	} else {
		s.emit(s.tr.Finish(res))
	}
	if len(s.answers) > 0 { // the turn ended with nothing more: the history still takes its answers
		s.fold()
	}
}

// configure sets the config options the client changed (session/set_config_option), showing the
// client the agent's options after each: what it answered, or on failure the ones it kept.
func (s *session) configure(changes []agui.ConfigChange) error {
	ctx := context.Background()
	for _, c := range changes {
		req := acp.SetSessionConfigOptionRequest{}
		switch v := c.Value.(type) {
		case bool:
			req.Boolean = &acp.SetSessionConfigOptionBoolean{SessionId: s.id, ConfigId: acp.SessionConfigId(c.ID), Type: "boolean", Value: v}
		case string:
			req.ValueId = &acp.SetSessionConfigOptionValueId{SessionId: s.id, ConfigId: acp.SessionConfigId(c.ID), Value: acp.SessionConfigValueId(v)}
		}
		r, err := s.conn.SetSessionConfigOption(ctx, req)
		s.mu.Lock()
		options := s.tr.State().ConfigOptions // on failure, show the options the agent kept
		if err == nil {
			options = r.ConfigOptions
		}
		s.emit(s.tr.Configure(options))
		s.stateChanged()
		s.mu.Unlock()
		if err != nil {
			return err
		}
	}
	return nil
}

// turn applies the client's config changes, then prompts, unless a cancel came first.
func (s *session) turn(changes []agui.ConfigChange, prompt acp.PromptRequest) (acp.PromptResponse, error) {
	ctx := context.Background()
	if err := s.configure(changes); err != nil {
		return acp.PromptResponse{}, err
	}
	if len(prompt.Prompt) == 0 { // the run only changed config options
		return acp.PromptResponse{StopReason: acp.StopReasonEndTurn}, nil
	}
	s.mu.Lock()
	cancelled := s.cancelled
	s.sent = !cancelled
	s.mu.Unlock()
	if cancelled {
		return acp.PromptResponse{StopReason: acp.StopReasonCancelled}, nil
	}
	// ponytail: an Abort between here and the SDK writing the prompt sends session/cancel just
	// before session/prompt, which the agent passes over (ACP cancels a session's turn, not a
	// request); closing it needs the SDK to say when a request is written.
	prompt.SessionId = s.id
	return s.conn.Prompt(ctx, prompt)
}

// dismiss answers every waiting agent request cancelled. Called with s.mu held.
func (s *session) dismiss() {
	for id, ch := range s.asked {
		close(ch)
		delete(s.asked, id)
		s.tr.Withdraw(id)
	}
}

// fold moves the last run into the transcript. Called with s.mu held.
func (s *session) fold() {
	if s.last != nil {
		s.messages = agui.Fold(s.messages, s.last.events)
		s.last = nil
	}
	s.messages = append(s.messages, s.answers...) // after the run that asked, before what the turn did next
	s.answers = nil
}

// message is an AG-UI message as the transcript keeps it.
func message(m types.Message) agui.Message {
	var out agui.Message
	raw, _ := json.Marshal(m)
	json.Unmarshal(raw, &out)
	return out
}

// load makes a session the harness keeps live (open: session/load): its history replays as
// session updates, which translate like a run and fold into the transcript.
func (s *session) load(ctx context.Context, open func(context.Context) ([]acp.SessionConfigOption, error)) error {
	s.mu.Lock()
	r := &run{id: "history", history: true, wake: make(chan struct{})}
	s.last = r
	out, _ := s.tr.Start(types.RunAgentInput{ThreadID: string(s.id), RunID: r.id})
	s.emit(out)
	s.mu.Unlock()
	options, err := open(ctx)
	err = refused(err) // the agent may answer it has no such session
	s.mu.Lock()
	defer s.mu.Unlock()
	if err == nil {
		s.emit(s.tr.Configure(options))
		s.stateChanged()
	}
	s.emit(s.tr.Finish(acp.PromptResponse{StopReason: acp.StopReasonEndTurn}))
	s.fold()
	return err
}

func (s *session) update(n acp.SessionNotification) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.steering > 0 {
		s.held = append(s.held, n)
		return
	}
	s.emit(s.tr.Update(n))
	s.stateChanged() // most updates are not state: State's readers find nothing to send
	// ponytail: every update wakes the readers to compare the state; wake only on state updates if that shows in a profile
}

func (s *session) permission(ctx context.Context, r acp.RequestPermissionRequest) acp.RequestPermissionResponse {
	if a, ok := s.ask(ctx, func() (string, []events.Event) { return s.tr.Permission(r) }); ok {
		return *a.Permission
	}
	return acp.RequestPermissionResponse{Outcome: acp.NewRequestPermissionOutcomeCancelled()}
}

func (s *session) elicitation(ctx context.Context, open func() (string, []events.Event)) acp.CreateElicitationResponse {
	if a, ok := s.ask(ctx, open); ok {
		return *a.Elicitation
	}
	return acp.CreateElicitationResponse{Cancel: &acp.CreateElicitationCancel{Action: "cancel"}}
}

// promptOf is the ACP prompt of a run's input, without the instructions the session already has in
// its system prompt: assistant-ui sends its system text (the page's instructions, and what the
// page's UIs share as the user changes them) as AG-UI context on every run, and the agent would
// keep a copy of the instructions in its history each turn. What is left of an entry goes as
// before; changed instructions are not the session's, so they go whole.
func (s *session) promptOf(in types.RunAgentInput) acp.PromptRequest {
	s.mu.Lock()
	system := s.system
	s.mu.Unlock()
	if system != "" {
		in.Context = slices.Clone(in.Context)
		for i, c := range in.Context {
			in.Context[i].Value = strings.TrimSpace(strings.Replace(c.Value, system, "", 1))
		}
		in.Context = slices.DeleteFunc(in.Context, func(c types.Context) bool { return c.Value == "" })
	}
	return agui.Prompt(in)
}

// offer makes tools the session's app tools, and tells the translator their names (it links the
// agent's reports of its calls of them to the calls). The caller holds s.mu, or the session is
// not in use yet.
func (s *session) offer(tools []types.Tool) error {
	for _, p := range s.served {
		s.tr.ServedTools(p.name, p.servedUIs())
	}
	if s.app == nil {
		return nil
	}
	if err := s.app.offer(tools); err != nil {
		return err
	}
	s.tr.AppTools(s.app.name, s.app.names())
	return nil
}

// mcpApp shows the UI of a served tool the agent called, on its tool call.
func (s *session) mcpApp(server, name, agentID string, args json.RawMessage, uri string, result any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.emit(s.tr.McpApp(server, name, agentID, args, uri, result))
}

// appTool has the client run the app tool the agent called, and returns its result. agentID is the
// agent's tool call id, when the agent named it with the request.
func (s *session) appTool(ctx context.Context, name string, args json.RawMessage, agentID string) *mcp.CallToolResult {
	a, ok := s.ask(ctx, func() (string, []events.Event) { return s.tr.AppToolCall(name, args, agentID) })
	if !ok {
		return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: "cancelled: the turn ended before the app answered"}}}
	}
	if a.Tool.Error != "" {
		return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: a.Tool.Error}}}
	}
	return &mcp.CallToolResult{Content: toolContent(a.Tool)}
}

// toolContent is the client's tool message as MCP content: its text, or its parts (AG-UI's tool
// message content is a string or content parts), text as text and inline images as images.
func toolContent(m *types.Message) []mcp.Content {
	if text, ok := m.ContentString(); ok {
		return []mcp.Content{&mcp.TextContent{Text: text}}
	}
	var parts []types.InputContent
	b, _ := json.Marshal(m.Content)
	json.Unmarshal(b, &parts)
	var out []mcp.Content
	for _, p := range parts {
		switch {
		case p.Type == types.InputContentTypeText:
			out = append(out, &mcp.TextContent{Text: p.Text})
		case p.Type == types.InputContentTypeImage && p.Source != nil && p.Source.Type == "data":
			data, err := base64.StdEncoding.DecodeString(p.Source.Value)
			if err == nil {
				out = append(out, &mcp.ImageContent{Data: data, MIMEType: p.Source.MimeType})
			}
		}
	}
	if out == nil {
		out = []mcp.Content{&mcp.TextContent{Text: ""}}
	}
	return out
}

// ask surfaces an agent request as an interrupt and blocks until a run resumes it, the turn
// ends, or the agent withdraws it (ctx).
func (s *session) ask(ctx context.Context, open func() (string, []events.Event)) (agui.Answer, bool) {
	s.mu.Lock()
	if !s.prompting { // no turn to answer it in
		s.mu.Unlock()
		return agui.Answer{}, false
	}
	s.drain() // the updates before the request come before it
	id, out := open()
	ch := make(chan agui.Answer, 1)
	s.asked[id] = ch
	s.emit(out)
	s.mu.Unlock()
	select {
	case a, ok := <-ch:
		return a, ok
	case <-ctx.Done():
		s.mu.Lock()
		delete(s.asked, id)
		s.tr.Withdraw(id)
		s.mu.Unlock()
		return agui.Answer{}, false
	}
}

// run is one AG-UI run's events: readers replay them from the start, then follow.
type run struct {
	id      string
	history bool // session/load's replay of the history, not a client's run
	mu      sync.Mutex
	events  []events.Event
	done    bool
	wake    chan struct{} // closed and replaced on every change
}

// emit appends events, ends the run if done, and wakes the readers.
func (r *run) emit(es []events.Event, done bool) {
	r.mu.Lock()
	r.events, r.done = append(r.events, es...), done
	close(r.wake)
	r.wake = make(chan struct{})
	r.mu.Unlock()
}

// seq yields the run's events from the first, following until the run ends or ctx does.
func (r *run) seq(ctx context.Context) iter.Seq[events.Event] {
	return func(yield func(events.Event) bool) {
		for sent := 0; ; {
			r.mu.Lock()
			es, done, wake := r.events[sent:], r.done, r.wake
			r.mu.Unlock()
			for _, e := range es {
				if !yield(e) {
					return
				}
			}
			sent += len(es)
			if done {
				return
			}
			select {
			case <-wake:
			case <-ctx.Done():
				return
			}
		}
	}
}
