// Package agui is an Anti-Corruption Layer between ACP (the agent) and AG-UI (the browser):
// a sans-IO translator. It turns ACP messages into AG-UI events and AG-UI input into ACP
// requests, and does no I/O. The mapping is GO_SPEC.md ("ACP -> AG-UI").
package agui

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
)

// Translator holds what the mapping needs to remember for one ACP session: the open text or
// reasoning segment and the tool calls still waiting for arguments or a result.
// Not safe for concurrent use.
type Translator struct {
	threadID, runID string                       // the current run; runID "" between runs
	lastRunID       string                       // the run that ended on an interrupt, for a turn that ends while paused
	n               int                          // ids minted in this run
	terminals       map[acp.ToolCallId]*terminal // display terminals still running, by tool call
	seg             segment                      // the open text or reasoning segment, id "" if none
	owner           string                       // the assistant message the next tool call belongs to, "" for a new one
	steered         bool                         // a steered message is the run's last message: a call after it opens its own
	steers          int                          // steered messages, each its own message
	tools           []*toolCall
	held            []acp.SessionNotification // conversation updates that came between runs
	pending         []*pending                // agent requests waiting for the user
	state           State
	shown           map[string]string // config values as the client was last shown them
	compactions     map[acp.CompactionId]*compaction
	apps            appTools                          // the app's tools, as the agent may name its calls of them
	served          map[string][]string               // the tools of each host MCP server served through the bridge
	servedUI        map[string]map[string]string      // and the UI of each (its resourceUri), by server and tool
	mcpApps         []*mcpApp                         // MCP Apps results whose tool call has not been reported yet
	children        map[acp.SessionId]*subagent       // the child sessions the agent announced (subagents.go)
	messages        map[acp.MessageId]*sessionMessage // inter-session messages in this session's transcript (subagents.go)
	parent          *Translator                       // for a child's translation: its parent's, whose ids it mints
}

// appTools are the names of the app's tools and of the MCP server the agent reaches them on.
type appTools struct {
	server string
	names  []string
}

// compaction is a context compaction's ACP state, as its activity shows it.
type compaction struct {
	CompactionId acp.CompactionId     `json:"compactionId"`
	Status       acp.CompactionStatus `json:"status"`
	Summary      []acp.ContentBlock   `json:"summary,omitempty"`
	Error        string               `json:"error,omitempty"`
}

// toolCall is an open tool call's ACP state; each update replaces the fields it carries.
type toolCall struct {
	acp.SessionUpdateToolCall
	ended  bool    // TOOL_CALL_END sent: arguments final
	hidden bool    // the agent's report of an app call whose MCP call has not come: not shown yet
	app    string  // the app tool this is the agent's call of, if any: the AG-UI tool call's name
	on     string  // the MCP server that tool is on (the app's, or one served through the bridge)
	mcp    *mcpApp // the MCP App this call shows, announced after its result
	shown  string  // its ACP data as last sent in its acp:tool activity
}

// terminal is a tool call's display terminal (the extension Claude, Codex and Pi share:
// _meta.terminal_info on the call, terminal_output_delta chunks or a whole terminal_output on its
// updates, terminal_exit at the end), shown as an acp:terminal activity: the command's output
// as it runs.
type terminal struct {
	activity   string          // its activity's id
	ToolCallID string          `json:"toolCallId"`
	Title      string          `json:"title,omitempty"` // its call's ACP title: what the call does, the command line for a shell
	Info       json.RawMessage `json:"terminal_info,omitempty"`
	Output     string          `json:"output"`
	Exit       json.RawMessage `json:"terminal_exit,omitempty"`
}

// apply applies a tool call update's display terminal metadata; changed reports whether it
// carried any.
func (d *terminal) apply(meta acp.Meta) (changed bool) {
	var chunk struct{ Data string }
	if raw, ok := meta["terminal_info"]; ok {
		d.Info, changed = raw, true
	}
	if meta.Get("terminal_output_delta", &chunk) == nil && chunk.Data != "" {
		d.Output, changed = d.Output+chunk.Data, true
	}
	if raw, ok := meta["terminal_output"]; ok && json.Unmarshal(raw, &chunk) == nil {
		d.Output, changed = chunk.Data, true // the whole output so far
	}
	if raw, ok := meta["terminal_exit"]; ok {
		d.Exit, changed = raw, true
	}
	return changed
}

func (c *toolCall) name() string {
	if c.Name != nil && *c.Name != "" {
		return *c.Name
	}
	return c.Title
}

// segment is the open text or reasoning message: its AG-UI id, its role ("assistant",
// "reasoning", or "user" when history replays the user's messages), and the ACP message id its
// chunks carry (a chunk of another ACP message starts a new segment).
type segment struct{ id, role, acpID string }

// New is a translator for the ACP session id.
func New(id acp.SessionId) *Translator { return &Translator{state: State{SessionID: id}} }

// Start begins an AG-UI run with the client's ids. Its resume entries answer open agent
// requests, its tool messages open app tool calls (the answers are returned by interrupt or
// tool call id); requests still open end the run again.
func (t *Translator) Start(in types.RunAgentInput) ([]events.Event, map[string]Answer) {
	t.threadID, t.runID, t.n, t.owner = in.ThreadID, in.RunID, 0, ""
	out := []events.Event{events.NewRunStartedEvent(in.ThreadID, in.RunID), events.NewStateSnapshotEvent(t.state)}
	t.shown = values(t.state.ConfigOptions)
	// What came between runs first: the agent's report of an app call it made is that call only
	// while the call is open (calling), so before this run's tool messages answer it.
	out = append(out, t.drain()...)
	answers := map[string]Answer{}
	for _, e := range in.Resume {
		if p := t.take(e.InterruptID, false); p != nil {
			answers[e.InterruptID] = p.answer(e)
		}
	}
	for _, m := range in.Messages {
		if m.Role != types.RoleTool {
			continue
		}
		if p := t.take(m.ToolCallID, true); p != nil {
			answers[m.ToolCallID] = Answer{Tool: &m}
		}
	}
	return append(out, t.interrupt()...), answers
}

// State is the session's AG-UI state now (for a thread fetched between runs).
func (t *Translator) State() State { return t.state }

// Show is the state for the client outside a run (a thread fetched, its state stream), recording
// its config values as shown, as a run's snapshot does: a user's later choice, even of the value
// the agent changed away from, is then seen as a change (ConfigChanges).
func (t *Translator) Show() State {
	t.shown = values(t.state.ConfigOptions)
	return t.state
}

// Steered translates a message the agent took into its running turn (the ACP steering extension)
// as the user's message in the conversation: the agent does not echo it. Held, like an update,
// while no run is open.
func (t *Translator) Steered(prompt []acp.ContentBlock) []events.Event {
	t.steers++
	id := acp.MessageId(fmt.Sprintf("steered-%d", t.steers)) // its own message, also after another steered one
	var out []events.Event
	for _, b := range prompt {
		out = append(out, t.Update(acp.SessionNotification{SessionId: t.state.SessionID, Update: acp.SessionUpdate{
			UserMessageChunk: &acp.SessionUpdateUserMessageChunk{Content: b, MessageId: &id},
		}})...)
	}
	if t.Running() { // sent whole: it ends now, not at the agent's next chunk
		out = append(out, t.closeSegment()...)
	}
	t.steered = true // also held: it is the next run's first message
	return out
}

// Running reports whether a run is open (it ends on Finish, Fail, or an interrupt).
func (t *Translator) Running() bool { return t.runID != "" }

// Update translates one ACP session/update. A conversation update between runs (an agent
// may greet before the first prompt) is held and translated at the start of the next run.
func (t *Translator) Update(n acp.SessionNotification) []events.Event {
	u := n.Update
	c := t.children[n.SessionId]
	if c == nil {
		if out, ok := t.stateUpdate(u); ok {
			return out
		}
	}
	if t.runID == "" {
		t.held = append(t.held, n)
		return nil
	}
	if c != nil {
		return t.childUpdate(c, n)
	}
	switch {
	case u.SubagentUpdate != nil:
		return t.subagentUpdate(*u.SubagentUpdate)
	case u.SessionMessage != nil:
		m, v := t.sessionMessage(u.SessionMessage.MessageId), u.SessionMessage
		set(&m.SenderSessionID, v.SenderSessionId)
		set(&m.RecipientSessionID, v.RecipientSessionId)
		set(&m.SenderMessageID, v.SenderMessageId)
		set(&m.RecipientMessageID, v.RecipientMessageId)
		set(&m.Content, v.Content)
		if m.Content == nil {
			m.Content = []acp.ContentBlock{}
		}
		return t.showSessionMessage(m)
	case u.SessionMessageChunk != nil:
		m := t.sessionMessage(u.SessionMessageChunk.MessageId)
		m.Content = append(m.Content, u.SessionMessageChunk.Content)
		return t.showSessionMessage(m)
	case u.AgentMessageChunk != nil:
		return t.say(u.AgentMessageChunk.Content, "assistant", u.AgentMessageChunk.MessageId)
	case u.UserMessageChunk != nil && onlyForModel(u.UserMessageChunk.Content): // the bridge's own, replayed
		return nil
	case u.UserMessageChunk != nil: // session/load's replay of the history, or a steered message
		return t.say(u.UserMessageChunk.Content, "user", u.UserMessageChunk.MessageId)
	case u.AgentThoughtChunk != nil:
		return t.say(u.AgentThoughtChunk.Content, "reasoning", u.AgentThoughtChunk.MessageId)
	case u.Notice != nil: // for the user now, not part of the history
		return append(t.closeSegment(), t.activity(t.id(), "acp:notice", u.Notice))
	case u.CompactionUpdate != nil:
		c := t.compaction(u.CompactionUpdate.CompactionId)
		c.Status = u.CompactionUpdate.Status
		set(&c.Summary, u.CompactionUpdate.Summary)
		set(&c.Error, u.CompactionUpdate.Error)
		return append(t.closeSegment(), t.activity("compaction-"+string(c.CompactionId), "acp:compaction", c))
	case u.CompactionSummaryChunk != nil:
		c := t.compaction(u.CompactionSummaryChunk.CompactionId)
		c.Summary = append(c.Summary, u.CompactionSummaryChunk.Content)
		return append(t.closeSegment(), t.activity("compaction-"+string(c.CompactionId), "acp:compaction", c))
	case u.ToolCall != nil:
		if c := t.tool(u.ToolCall.ToolCallId); c != nil { // sent again: a full replacement
			c.SessionUpdateToolCall = *u.ToolCall
			return append(t.terminalShown(c.ToolCallId, u.ToolCall.Meta), t.progress(c)...)
		}
		c := &toolCall{SessionUpdateToolCall: *u.ToolCall}
		c.on, c.app = t.appOf(c)
		if name := t.named(c.ToolCallId); name != "" {
			c.on, c.app = t.apps.server, name
		}
		mine := c.app != "" && c.on == t.apps.server // a served server's tool stays the agent's own call
		if mine && t.calling(c) {                    // the app's call of it came first and is shown: that is this call
			return t.terminalShown(c.ToolCallId, u.ToolCall.Meta)
		}
		t.tools = append(t.tools, c)
		if mine { // shown when its MCP call comes (AppToolCall): the client runs the calls it is shown
			c.hidden = true
			return t.progress(c)
		}
		name := c.name()
		if c.app != "" {
			name = c.app
		}
		out := append(t.closeSegment(), t.toolCallStart(c.ToolCallId, name)...)
		t.linkMcpApp(c)
		return append(append(out, t.terminalShown(c.ToolCallId, u.ToolCall.Meta)...), t.progress(c)...)
	case u.ToolCallUpdate != nil:
		c := t.tool(u.ToolCallUpdate.ToolCallId)
		if c == nil { // a call we never saw, or one already done whose terminal goes on (a background command)
			meta, _ := u.ToolCallUpdate.Meta.Value()
			return t.terminalShown(u.ToolCallUpdate.ToolCallId, meta)
		}
		u := u.ToolCallUpdate
		c.apply(acp.ToolCallUpdate{Content: u.Content, Kind: u.Kind, Locations: u.Locations, Name: u.Name,
			RawInput: u.RawInput, RawOutput: u.RawOutput, Status: u.Status, Title: u.Title, ToolCallId: u.ToolCallId})
		meta, _ := u.Meta.Value()
		t.linkMcpApp(c)
		return append(t.terminalShown(c.ToolCallId, meta), t.progress(c)...)
	}
	return nil
}

// Finish ends the turn when the ACP prompt returns, and the run if one is open.
func (t *Translator) Finish(r acp.PromptResponse) []events.Event {
	opts := []events.RunFinishedOption{events.WithSuccessOutcome()}
	switch r.StopReason {
	case acp.StopReasonEndTurn:
	case acp.StopReasonCancelled: // AG-UI's own outcome for a stopped run (the Go SDK names no constant)
		opts = []events.RunFinishedOption{events.WithOutcome(events.RunFinishedOutcome{Type: "cancelled"})}
	default: // max tokens, refusal...: AG-UI has no outcome for them, so the result says why
		opts = append(opts, events.WithResult(map[string]any{"stopReason": r.StopReason}))
	}
	if u := r.Usage; u != nil {
		opts = append(opts, events.WithUsage([]events.TokenUsage{{InputTokens: &u.InputTokens, OutputTokens: &u.OutputTokens,
			TotalTokens: &u.TotalTokens, ReasoningTokens: u.ThoughtTokens, CachedInputTokens: u.CachedReadTokens,
			CacheWriteInputTokens: u.CachedWriteTokens}}))
	}
	return t.endTurn(string(r.StopReason), func() events.Event {
		return events.NewRunFinishedEventWithOptions(t.threadID, t.runID, opts...)
	})
}

// Fail ends the run when the ACP prompt fails.
func (t *Translator) Fail(err error) []events.Event {
	message := err.Error()
	opts := []events.RunErrorOption{events.WithRunID(t.runID)}
	if e := (*acp.RequestError)(nil); errors.As(err, &e) { // the agent's own words, not the JSON-RPC error
		message = e.Message
		if e.Code == acp.NewAuthRequired(nil).Code { // ACP's error name: the page offers sign-in
			opts = append(opts, events.WithErrorCode("auth_required"))
		}
	}
	return t.endTurn("error", func() events.Event { return events.NewRunErrorEvent(message, opts...) })
}

// endTurn closes what the turn left open, with the reason as the open tool calls' result, and
// ends the run with last. A turn that ends while no run is open (cancelled while waiting for the
// user) closes into the run it paused in instead: those events belong to that run's transcript.
func (t *Translator) endTurn(reason string, last func() events.Event) []events.Event {
	t.pending = nil
	paused := t.runID == ""
	if paused && t.lastRunID == "" {
		return nil
	}
	var out []events.Event
	if paused {
		t.runID = t.lastRunID
		out = t.drain()
	}
	out = append(out, t.closeSegment()...)
	out = append(out, t.closeTools(reason)...)
	out = append(out, t.endSubagents(reason)...)
	if !paused {
		out = append(out, last())
	}
	t.runID, t.lastRunID, t.owner, t.steered = "", "", "", false
	return out
}

// drain translates the conversation updates held between runs.
func (t *Translator) drain() []events.Event {
	held := t.held
	t.held = nil
	var out []events.Event
	for _, n := range held {
		out = append(out, t.Update(n)...)
	}
	return out
}

// id mints an id for what the translator creates (messages, activities, questions, app tool
// calls): the client's run id, which is unique, and a count. Between runs (a turn paused on an
// interrupt) it is the paused run's.
func (t *Translator) id() string {
	if t.parent != nil { // a child's: unique in the parent's run
		return t.parent.id()
	}
	run := t.runID
	if run == "" {
		run = t.lastRunID
	}
	t.n++
	return fmt.Sprintf("%s-%d", run, t.n)
}

func (t *Translator) say(c acp.ContentBlock, role string, messageID *acp.MessageId) []events.Event {
	var acpID string
	if messageID != nil {
		acpID = string(*messageID)
	}
	if c.Text == nil {
		return append(t.closeSegment(), t.activity(t.id(), "acp:content", c))
	}
	if c.Text.Text == "" {
		return nil
	}
	var out []events.Event
	if t.seg.id == "" || t.seg.role != role || t.seg.acpID != acpID {
		out = t.closeSegment()
		t.seg = segment{t.id(), role, acpID}
		t.owner = "" // reasoning belongs to the assistant message after it (AG-UI's convention)
		if role == "assistant" {
			t.owner, t.steered = t.seg.id, false
		}
		if role == "reasoning" {
			out = append(out, events.NewReasoningStartEvent(t.seg.id), events.NewReasoningMessageStartEvent(t.seg.id, "reasoning"))
		} else {
			out = append(out, events.NewTextMessageStartEvent(t.seg.id, events.WithRole(role)))
		}
	}
	if role == "reasoning" {
		return append(out, events.NewReasoningMessageContentEvent(t.seg.id, c.Text.Text))
	}
	return append(out, events.NewTextMessageContentEvent(t.seg.id, c.Text.Text))
}

// activity carries ACP data that AG-UI has no event for (an image or resource in a message, a
// notice, a compaction) as an AG-UI activity of activityType, its content the ACP object as is.
// A snapshot with an id already sent replaces that activity.
func (t *Translator) activity(id, activityType string, v any) events.Event {
	var content map[string]any
	raw, _ := json.Marshal(v)
	json.Unmarshal(raw, &content)
	return events.NewActivitySnapshotEvent(id, activityType, content)
}

func (t *Translator) compaction(id acp.CompactionId) *compaction {
	if t.compactions == nil {
		t.compactions = map[acp.CompactionId]*compaction{}
	}
	if t.compactions[id] == nil {
		t.compactions[id] = &compaction{CompactionId: id}
	}
	return t.compactions[id]
}

// closeSegment ends the open text or reasoning segment, if any.
func (t *Translator) closeSegment() []events.Event {
	id, role := t.seg.id, t.seg.role
	t.seg = segment{}
	switch {
	case id == "":
		return nil
	case role == "reasoning":
		return []events.Event{events.NewReasoningMessageEndEvent(id), events.NewReasoningEndEvent(id)}
	}
	return []events.Event{events.NewTextMessageEndEvent(id)}
}

// progress sends a tool call's arguments once they are final (the call left "pending"), and
// its result once it completed or failed. ACP replaces the input wholesale as it grows, while
// AG-UI concatenates argument deltas, so the arguments go out once.
func (t *Translator) progress(c *toolCall) []events.Event {
	var out []events.Event
	if c.hidden { // an app call the agent never made shows once it has a result (a loaded history)
		if c.Status != acp.ToolCallStatusCompleted && c.Status != acp.ToolCallStatusFailed {
			return nil
		}
		out = t.reveal(c)
	}
	done := c.Status == acp.ToolCallStatusCompleted || c.Status == acp.ToolCallStatusFailed
	if !c.hidden && !done {
		// A call without its result yet whose ACP data its AG-UI events don't show: its content as
		// it runs (a script's progress, a diff, text), or its title when TOOL_CALL_START names it
		// otherwise (ACP's name, the tool's own, which assistant-ui picks a renderer by: Pi's MCP
		// tools, titled by their display name). AG-UI has no event for a call's data before its
		// result, so an activity carries it, by its id, again each time it changes. Its result
		// supersedes it (a client reads the result's).
		shown := c.view()
		shown.Status = "" // re-sent when what it shows changes, not its status: running or done is its result's
		if raw, _ := json.Marshal(shown); string(raw) != c.shown {
			c.shown = string(raw)
			out = append(out, t.activity("tool-"+string(c.ToolCallId), "acp:tool", toolShown{string(c.ToolCallId), c.view()}))
		}
	}
	if !c.ended && c.Status != "" && c.Status != acp.ToolCallStatusPending {
		out = append(out, t.end(c)...)
	}
	if c.Status == acp.ToolCallStatusCompleted || c.Status == acp.ToolCallStatusFailed {
		out = append(out, t.result(c, resultText(c))...)
	}
	return out
}

// terminalShown is a tool call's display terminal as its activity, when the update changed it.
// ponytail: each chunk re-sends the whole output (AG-UI's JSON Patch cannot append to a
// string); send a delta appending to an array of chunks if long outputs show in a profile.
// A terminal outlives its call: a background command's call completes at once, and its output
// and exit come after.
func (t *Translator) terminalShown(id acp.ToolCallId, meta acp.Meta) []events.Event {
	d := t.terminals[id]
	if d == nil {
		if _, ok := meta["terminal_info"]; !ok {
			return nil
		}
		// Its own id, from its call's: minting one would shift the run's other ids.
		d = &terminal{activity: "terminal-" + string(id), ToolCallID: string(id)}
		if t.terminals == nil {
			t.terminals = map[acp.ToolCallId]*terminal{}
		}
		t.terminals[id] = d
	}
	if !d.apply(meta) {
		return nil
	}
	if c := t.tool(id); c != nil {
		d.Title = c.Title
	}
	if d.Exit != nil {
		delete(t.terminals, id) // done
	}
	return []events.Event{t.activity(d.activity, "acp:terminal", d)}
}

// closeTools ends the tool calls still open when the turn ends, with the reason as result.
func (t *Translator) closeTools(reason string) []events.Event {
	var out []events.Event
	for len(t.tools) > 0 {
		c := t.tools[0]
		out = append(out, t.reveal(c)...)
		if !c.ended {
			out = append(out, t.end(c)...)
		}
		out = append(out, t.result(c, reason)...)
	}
	return out
}

// reveal shows a hidden app call's report (TOOL_CALL_START), to end it with its result.
func (t *Translator) reveal(c *toolCall) []events.Event {
	if !c.hidden {
		return nil
	}
	c.hidden = false
	return append(t.closeSegment(), t.toolCallStart(c.ToolCallId, c.app)...)
}

// toolCallStart starts a tool call in the run's current assistant message (parentMessageId), else
// in a new one, as AG-UI's reference integrations attach a call to the current assistant message.
// ACP tool calls name no message, so the current one is the run's latest assistant text, or the
// message the run's first call opened; tool results and activities in between don't end it, and
// reasoning or a user's message does (a reasoning record belongs to the assistant one after it).
// The history (Messages) follows it (GO_SPEC, "parentMessageId").
func (t *Translator) toolCallStart(id acp.ToolCallId, name string) []events.Event {
	var out []events.Event
	if t.owner == "" {
		t.owner = string(id) + "-message" // the call's own id names its message, as history always has
		if t.steered {
			// After a steered user message, react-ag-ui keeps a call in the message it streams, which the
			// steered one has become (it takes a text message's role as the assistant's): opened as a
			// text message, the call's own message is the one it streams.
			out = append(out, events.NewTextMessageStartEvent(t.owner, events.WithRole("assistant")), events.NewTextMessageEndEvent(t.owner))
		}
	}
	t.steered = false
	return append(out, events.NewToolCallStartEvent(string(id), name, events.WithParentMessageID(t.owner)))
}

func (t *Translator) end(c *toolCall) []events.Event {
	c.ended = true
	var out []events.Event
	if len(c.RawInput) > 0 && string(c.RawInput) != "null" {
		out = append(out, events.NewToolCallArgsEvent(string(c.ToolCallId), compact(c.RawInput)))
	}
	return append(out, events.NewToolCallEndEvent(string(c.ToolCallId)))
}

// result ends a tool call with TOOL_CALL_RESULT; the event's metadata carries the call's ACP
// data verbatim (metadata.acp: what it is, its status, its presentation and raw output). An MCP
// App the call shows follows it, as AG-UI's mcp-apps middleware orders them: react-ag-ui then
// keeps the app's MCP result for the app and the agent's text as the model's.
func (t *Translator) result(c *toolCall, text string) []events.Event {
	for k, o := range t.tools {
		if o == c {
			t.tools = append(t.tools[:k], t.tools[k+1:]...)
			break
		}
	}
	e := events.NewToolCallResultEvent(t.id(), string(c.ToolCallId), text)
	e.Metadata = map[string]any{"acp": c.view()}
	a := c.mcp
	if uri := t.servedUI[c.on][c.app]; a == nil && uri != "" {
		// No live call (session/load's replay of the history): the tool's UI, with the result the
		// agent recorded, its text.
		a = &mcpApp{server: c.on, name: c.app, uri: uri, result: map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}}}
	}
	if a != nil {
		return []events.Event{e, t.activity("mcp-app-"+string(c.ToolCallId), "mcp-apps", map[string]any{
			"toolCallId": c.ToolCallId, "resourceUri": a.uri, "serverId": a.server, "result": a.result})}
	}
	return []events.Event{e}
}

func (c *toolCall) view() acpView {
	return acpView{c.Title, c.Kind, c.Status, c.Locations, c.Content, c.RawOutput}
}

// toolShown is a running call's acp:tool activity: its ACP data, as its result carries it, by its id.
type toolShown struct {
	ToolCallID string `json:"toolCallId"`
	acpView
}

// acpView is a tool call's ACP data, verbatim: title and kind, status (a call the turn ended
// leaves pending or in progress), presentation (diffs, terminals, locations), raw output.
type acpView struct {
	Title     string                 `json:"title,omitempty"`
	Kind      acp.ToolKind           `json:"kind,omitempty"`
	Status    acp.ToolCallStatus     `json:"status,omitempty"`
	Locations []acp.ToolCallLocation `json:"locations,omitempty"`
	Content   []acp.ToolCallContent  `json:"content,omitempty"`
	RawOutput json.RawMessage        `json:"rawOutput,omitempty"`
}

func (t *Translator) tool(id acp.ToolCallId) *toolCall {
	for _, c := range t.tools {
		if c.ToolCallId == id {
			return c
		}
	}
	return nil
}

func (c *toolCall) apply(u acp.ToolCallUpdate) {
	if name, ok := u.Name.Value(); ok {
		c.Name = &name
	}
	set(&c.Title, u.Title)
	set(&c.Kind, u.Kind)
	set(&c.Status, u.Status)
	set(&c.Content, u.Content)
	set(&c.Locations, u.Locations)
	set(&c.RawInput, u.RawInput)
	set(&c.RawOutput, u.RawOutput)
}

// set applies an ACP patch field: unset keeps, null clears, a value replaces.
func set[T any](dst *T, p acp.Patch[T]) {
	if v, ok := p.Value(); ok {
		*dst = v
	} else if p.IsNull() {
		var zero T
		*dst = zero
	}
}

// resultText is what a tool call produced, as text: its content blocks (what ACP means clients
// to show), else its raw output, else its status. AG-UI requires a non-empty result.
func resultText(t *toolCall) string {
	var parts []string
	for _, c := range t.Content {
		if c.Content != nil && c.Content.Content.Text != nil {
			parts = append(parts, c.Content.Content.Text.Text)
		}
	}
	if text := strings.Join(parts, "\n"); text != "" {
		return text
	}
	var s string
	if json.Unmarshal(t.RawOutput, &s) == nil && s != "" {
		return s
	}
	if len(t.RawOutput) > 0 && string(t.RawOutput) != "null" {
		return compact(t.RawOutput)
	}
	return string(t.Status)
}

func compact(raw json.RawMessage) string {
	var b bytes.Buffer
	if json.Compact(&b, raw) != nil {
		return string(raw)
	}
	return b.String()
}
