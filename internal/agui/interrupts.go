package agui

import (
	"encoding/json"
	"maps"
	"reflect"
	"slices"
	"strings"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
)

// Agent requests that wait for the user (permission, elicitation) become AG-UI interrupts:
// the run finishes with them, and the next run's resume entries answer them. A call of one of
// the app's tools (AG-UI tools) pauses the run the same way, as an AG-UI tool call the client
// runs; the next run's tool message answers it. Several can be open at once; one that comes
// between runs is surfaced at the start of the next run.

// Answer is the ACP response to one agent request, built from the user's resume entry.
type Answer struct {
	Permission  *acp.RequestPermissionResponse
	Elicitation *acp.CreateElicitationResponse
	Tool        *types.Message // the client's tool message, for an app tool call
}

type pending struct {
	shown      bool            // a run's end named it: the client knows of it
	interrupt  types.Interrupt // ID only, for an app tool call
	permission *acp.RequestPermissionRequest
	form       *acp.CreateElicitationForm
	url        *acp.CreateElicitationUrl
	call       *appCall
}

// appCall is a call of an app tool, shown to the client once. It is the agent's own tool call
// when the agent reported one for it (started: its TOOL_CALL_START went out; ended: its END too),
// or named it (byID: its id is the agent's tool call id).
type appCall struct {
	byID           bool
	name           string
	args           json.RawMessage
	started, ended bool
}

// approvalSchema is AG-UI's tool approval payload ({approved, reason?}, which assistant-ui
// renders as approve/deny), and optionally which of the agent's options the user picked.
func approvalSchema(options []acp.PermissionOption) map[string]any {
	ids := make([]any, len(options))
	for i, o := range options {
		ids[i] = string(o.OptionId)
	}
	return map[string]any{
		"type": "object",
		"properties": map[string]any{
			"approved": map[string]any{"type": "boolean"},
			"reason":   map[string]any{"type": "string"},
			"optionId": map[string]any{"type": "string", "enum": ids},
		},
		"required": []any{"approved"},
	}
}

// Permission surfaces an ACP permission request as an approval bound to its tool call
// (reason "tool_call"), showing the call first if the agent never announced it; an app call not
// shown yet is not bound (no toolCallId). The interrupt's
// metadata carries the agent's options (allow once, always allow...: metadata.acp.options), so
// a client can offer them, and what the call will do as ACP describes it (an edit's diff, the
// command: metadata.acp.content), so the user sees it before deciding. It returns the interrupt
// id that the answer will carry.
func (t *Translator) Permission(r acp.RequestPermissionRequest) (string, []events.Event) {
	var out []events.Event
	var c *toolCall
	var subagent string // a child session's request: its call is the child's, and so is the approval
	if t.children[r.SessionId] != nil {
		subagent = string(r.SessionId)
	}
	out = append(out, t.scope(r.SessionId, func(t *Translator) []events.Event {
		var out []events.Event
		c = t.tool(r.ToolCall.ToolCallId)
		if c != nil { // the request's view of the call is an update of it, shown as one
			c.apply(r.ToolCall)
			out = t.progress(c)
		} else { // the agent never announced the call: the request does
			c = &toolCall{SessionUpdateToolCall: acp.SessionUpdateToolCall{ToolCallId: r.ToolCall.ToolCallId}}
			c.apply(r.ToolCall)
			out = t.Update(acp.SessionNotification{SessionId: t.state.SessionID, Update: acp.SessionUpdate{ToolCall: &c.SessionUpdateToolCall}})
			if n := t.tool(c.ToolCallId); n != nil {
				c = n
			}
		}
		return out
	})...)
	// An app call not shown yet (its MCP call comes after the approval) is not named: react-ag-ui
	// never runs a call an interrupt names, so the page could not run it once allowed. The approval
	// then stands alone, and the call shows when its MCP call comes.
	bound := string(c.ToolCallId)
	if c.hidden {
		bound = ""
	}
	t.pending = append(t.pending, &pending{
		interrupt: types.Interrupt{ID: t.id(), Reason: "tool_call", ToolCallID: bound, Message: c.Title, SubagentRunID: subagent,
			ResponseSchema: approvalSchema(r.Options), Metadata: types.Metadata{"acp": map[string]any{"options": r.Options, "content": c.Content}}},
		permission: &r,
	})
	id := t.pending[len(t.pending)-1].interrupt.ID
	return id, append(out, t.interrupt()...)
}

// Elicitation surfaces an ACP form elicitation as AG-UI's input_required interrupt, whose
// response schema is the requested schema (as ACP types it): the answer is the form's values.
func (t *Translator) Elicitation(f acp.CreateElicitationForm) (string, []events.Event) {
	id := t.id()
	var schema map[string]any
	raw, _ := json.Marshal(f.RequestedSchema)
	json.Unmarshal(raw, &schema)
	t.pending = append(t.pending, &pending{
		interrupt: types.Interrupt{ID: id, Reason: "input_required", Message: f.Message, ResponseSchema: schema, SubagentRunID: t.childOf(f.Session)},
		form:      &f,
	})
	return id, t.interrupt()
}

// URLElicitation surfaces an ACP URL elicitation (the agent asks the user to open a link, e.g.
// to authorize access) as an input_required interrupt with nothing to fill in: the URL is in its
// metadata (metadata.acp: url, elicitationId), and answering is the user's consent to open it
// (ACP: not that what happens there is done). It returns the interrupt id.
func (t *Translator) URLElicitation(u acp.CreateElicitationUrl) (string, []events.Event) {
	id := t.id()
	t.pending = append(t.pending, &pending{
		interrupt: types.Interrupt{ID: id, Reason: "input_required", Message: u.Message, SubagentRunID: t.childOf(u.Session),
			ResponseSchema: map[string]any{"type": "object", "properties": map[string]any{}},
			Metadata:       types.Metadata{"acp": map[string]any{"url": u.Url, "elicitationId": u.ElicitationId}}},
		url: &u,
	})
	return id, t.interrupt()
}

// AppTools tells the translator the app's tools and the name of the MCP server the agent reaches
// them on, so it can tell the agent's calls of them (its tool_call reports) apart.
func (t *Translator) AppTools(server string, names []string) { t.apps = appTools{server, names} }

// AppToolCall surfaces the agent's call of an app tool as an AG-UI tool call, and finishes the
// run so the client runs it. It returns the tool call id that the client's tool message carries.
// The agent reports its MCP tool calls too (ACP tool_call): the one for this call is this call, so
// the client sees one tool call, the agent's id. agentID is the agent's tool call id when the
// agent names it with the MCP request (its _meta toolCallId), which picks the report; else the
// report with the same arguments.
func (t *Translator) AppToolCall(name string, args json.RawMessage, agentID string) (string, []events.Event) {
	call := &appCall{name: name, args: args}
	id := ""
	for k, c := range t.tools {
		if agentID != "" && string(c.ToolCallId) == agentID && c.app != name {
			agentID = "" // its report went out under another name: the client could not run it; two calls
			break
		}
		if c.on == t.apps.server && c.app == name && (agentID == "" && sameArgs(c.RawInput, args) || agentID != "" && string(c.ToolCallId) == agentID) {
			t.tools = append(t.tools[:k], t.tools[k+1:]...) // its updates now are the app's call's: the client answers it
			id, call.started, call.ended = string(c.ToolCallId), !c.hidden, c.ended && !c.hidden
			break
		}
	}
	if id == "" && agentID != "" {
		id, call.byID = agentID, true // its report, when it comes, is this call (calling)
	}
	if id == "" {
		id = t.id() // unique beyond this translator: a client keeps the tool messages of earlier calls
	}
	t.pending = append(t.pending, &pending{interrupt: types.Interrupt{ID: id}, call: call})
	return id, t.interrupt()
}

// calling reports whether the agent's tool call c is an open app call (the MCP call came before
// the agent's report of it): the call it names (byID), shown or not, else a shown one with the
// same arguments. Its report then sends nothing: the call is shown as the app's.
func (t *Translator) calling(c *toolCall) bool {
	for _, p := range t.pending {
		if p.call == nil || p.call.started || p.call.name != c.app {
			continue
		}
		if p.call.byID && p.interrupt.ID == string(c.ToolCallId) || !p.call.byID && p.shown && sameArgs(c.RawInput, p.call.args) {
			p.call.started = p.shown // shown: its START went out; else it goes out when shown
			return true
		}
	}
	return false
}

// named is the app tool of the open app call the agent named with this id, "" if none: its report
// is that call, whatever its name.
func (t *Translator) named(id acp.ToolCallId) string {
	for _, p := range t.pending {
		if p.call != nil && p.call.byID && p.interrupt.ID == string(id) {
			return p.call.name
		}
	}
	return ""
}

// appOf is the app tool the agent's tool call c calls, "" if none: what its name stands for
// (appName). A served tool's UI goes on the report its MCP request names by id (McpApp). For the
// rest the name is needed: a page tool's report is held back until its MCP call comes (the client
// runs every call it is shown), so only a report the name marks can be the page's call, which the
// id then picks (AppToolCall); and a replayed history has no MCP call, so its tool's UI is by name.
func (t *Translator) appOf(c *toolCall) (server, tool string) {
	if n := t.appName(c.name()); n != "" {
		return t.apps.server, n
	}
	for server, names := range t.served { // The same rule for a served server's tools
		if n := nameOn(server, names, c.name()); n != "" {
			return server, n
		}
	}
	return "", ""
}

// appName is the app tool an agent's tool call name stands for, "" if none.
// ponytail: ACP leaves how an agent names an MCP tool to the agent; this takes the tool's name
// after separators after the server's name, itself at the start or after a separator (Claude,
// Pi: mcp__<server>__<tool>). An agent that names them otherwise shows two calls, its own and
// the app's: ACP's tool call names no MCP server or tool (the MCP-over-ACP RFD links only the
// other way, from an MCP request to its tool call).
//
// The bridge's own server holds only the page's tools, so a call named <agent prefix><sep><server><sep><tool> is
// one of them even when the page doesn't offer it now: a history replayed by session/load names its calls so
// (Claude: mcp__web__update_artifact), before the page offers update_artifact (assistant-ui adds it once an
// artifact is in the thread), and assistant-ui folds an artifact's updates by that exact name. The agent's prefix
// is one word (mcp), so another server's tool that merely contains our name (mcp__other__web_x, web_search) isn't.
func (t *Translator) appName(name string) string {
	if n := nameOn(t.apps.server, t.apps.names, name); n != "" {
		return n
	}
	const seps = "_-./:"
	server := t.apps.server
	for i := strings.Index(name, server); server != "" && i > 0; i = indexFrom(name, server, i+1) {
		prefix, tool := strings.TrimRight(name[:i], seps), strings.TrimLeft(name[i+len(server):], seps)
		if prefix != "" && prefix != name[:i] && !strings.ContainsAny(prefix, seps) && tool != "" && tool != name[i+len(server):] {
			return tool
		}
	}
	return ""
}

// indexFrom is strings.Index of sub in s at or after from, -1 if none.
func indexFrom(s, sub string, from int) int {
	if from > len(s) {
		return -1
	}
	if i := strings.Index(s[from:], sub); i >= 0 {
		return from + i
	}
	return -1
}

// nameOn is the tool of names on server that an agent's tool call name stands for, "" if none:
// the tool's name after the server's and a separator, the server's at the start or after one.
func nameOn(server string, names []string, name string) string {
	const seps = "_-./:"
	for _, n := range names {
		prefix, ok := strings.CutSuffix(name, n)
		rest := strings.TrimRight(prefix, seps)
		if !ok || server == "" || rest == prefix {
			continue
		}
		if before, ok := strings.CutSuffix(rest, server); ok && (before == "" || strings.ContainsAny(before[len(before)-1:], seps)) {
			return n
		}
	}
	return ""
}

// ServedTools tells the translator the tools of a host MCP server the bridge serves to the agent,
// each with its UI (MCP Apps: _meta.ui.resourceUri, "" for none), so the agent's reports of its
// calls of them are told apart by the same origin rule as the app's tools, and a call replayed
// from history shows its tool's UI.
func (t *Translator) ServedTools(server string, tools map[string]string) {
	if t.served == nil {
		t.served, t.servedUI = map[string][]string{}, map[string]map[string]string{}
	}
	t.served[server] = slices.Sorted(maps.Keys(tools))
	t.servedUI[server] = tools
}

// mcpApp is the result of a served tool that has a UI (MCP Apps: the tool's _meta.ui.resourceUri).
type mcpApp struct {
	server, name, agentID string
	args                  json.RawMessage
	uri                   string
	result                any
}

// McpApp shows a served tool's UI on the agent's tool call of it: the AG-UI activity
// assistant-ui documents for MCP Apps (ACTIVITY_SNAPSHOT "mcp-apps": toolCallId, resourceUri,
// serverId, result). The call is the agent's report with the id the request named (agentID), or
// else the same tool and arguments; if the report has not come yet, the app waits for it.
func (t *Translator) McpApp(server, name, agentID string, args json.RawMessage, uri string, result any) []events.Event {
	t.mcpApps = append(t.mcpApps, &mcpApp{server, name, agentID, args, uri, result})
	for _, c := range t.tools {
		t.linkMcpApp(c)
	}
	return nil
}

// linkMcpApp gives tool call c the waiting MCP App it is the report of; result announces it.
func (t *Translator) linkMcpApp(c *toolCall) {
	if c.mcp != nil {
		return
	}
	for k, a := range t.mcpApps {
		same := a.agentID != "" && string(c.ToolCallId) == a.agentID ||
			a.agentID == "" && c.on == a.server && c.app == a.name && sameArgs(c.RawInput, a.args)
		if same {
			t.mcpApps = append(t.mcpApps[:k], t.mcpApps[k+1:]...)
			c.mcp = a
			return
		}
	}
}

// sameArgs reports whether two JSON arguments are the same value (absent is no arguments).
func sameArgs(a, b json.RawMessage) bool {
	var x, y any
	if json.Unmarshal(a, &x) != nil {
		x = nil
	}
	if json.Unmarshal(b, &y) != nil {
		y = nil
	}
	if x == nil {
		x = map[string]any{}
	}
	if y == nil {
		y = map[string]any{}
	}
	return reflect.DeepEqual(x, y)
}

// interrupt finishes the current run on the open requests, after closing what is open (the
// text segment, the tool calls' arguments: their results come in a later run) and showing the
// app tool calls: with the interrupts, or with success when only app tool calls are open.
func (t *Translator) interrupt() []events.Event {
	if t.runID == "" || len(t.pending) == 0 {
		return nil
	}
	out := t.closeSegment()
	for _, c := range t.tools {
		if !c.ended && !c.hidden {
			out = append(out, t.end(c)...)
		}
	}
	var interrupts []types.Interrupt
	var calls []string
	for _, p := range t.pending {
		first := !p.shown
		p.shown = true
		c := p.call
		if c == nil {
			interrupts = append(interrupts, p.interrupt)
			continue
		}
		calls = append(calls, p.interrupt.ID)
		if first {
			if !c.started {
				out = append(out, t.toolCallStart(acp.ToolCallId(p.interrupt.ID), c.name)...)
			}
			if !c.ended {
				if len(c.args) > 0 && string(c.args) != "null" {
					out = append(out, events.NewToolCallArgsEvent(p.interrupt.ID, compact(c.args)))
				}
				out = append(out, events.NewToolCallEndEvent(p.interrupt.ID))
			}
		}
	}
	// The app answers only its own calls: the agent's other open tool calls (the agent's own
	// record of the app tool call among them) get their results in a later run.
	outcome := events.WithOutcome(events.RunFinishedOutcome{Type: events.RunFinishedOutcomeTypeSuccess, PendingToolCallIDs: calls})
	if len(interrupts) > 0 {
		outcome = events.WithInterruptOutcome(interrupts)
	}
	out = append(out, t.suspendSubagents(interrupts)...)
	out = append(out, events.NewRunFinishedEventWithOptions(t.threadID, t.runID, outcome))
	t.runID, t.lastRunID, t.owner, t.steered = "", t.runID, "", false
	return out
}

// AwaitsCalls reports whether the turn waits only on frontend calls the client was shown: the run
// that showed them has finished (a run's end is what shows a request), and nothing but their
// answers continues the thread.
func (t *Translator) AwaitsCalls() bool {
	calls := false
	for _, p := range t.pending {
		if !p.shown {
			continue
		}
		if p.call == nil {
			return false
		}
		calls = true
	}
	return calls
}

// Answered takes the open requests when the tool messages answer every one the client was shown:
// a thread continues once the next run's messages answer each pending frontend call (AG-UI 1.0,
// Frontend tools). With one left unanswered (a call without a tool message, a permission, an
// elicitation) it takes none. A request that came after the run finished was never shown, so the
// client cannot answer it: it stays open for the turn's end to withdraw.
func (t *Translator) Answered(messages []types.Message) map[string]Answer {
	answers := map[string]Answer{}
	var unseen []*pending
	for _, p := range t.pending {
		if !p.shown {
			unseen = append(unseen, p)
			continue
		}
		i := slices.IndexFunc(messages, func(m types.Message) bool { return m.Role == types.RoleTool && m.ToolCallID == p.interrupt.ID })
		if p.call == nil || i < 0 {
			return nil
		}
		answers[p.interrupt.ID] = Answer{Tool: &messages[i]}
	}
	if len(answers) > 0 {
		t.pending = unseen
	}
	return answers
}

// Withdraw drops an open request the agent took back (it cancelled it, or went away).
func (t *Translator) Withdraw(id string) {
	if t.take(id, false) == nil {
		t.take(id, true)
	}
}

// answer turns the user's resume entry into the ACP response. The payload is what the
// interrupt's response schema describes; a cancelled entry is the user saying no.
func (p *pending) answer(e types.ResumeEntry) Answer {
	payload, _ := e.Payload.(map[string]any)
	cancelled := e.Status == types.ResumeStatusCancelled
	if p.permission != nil {
		res := acp.RequestPermissionResponse{Outcome: acp.NewRequestPermissionOutcomeCancelled()}
		if !cancelled {
			// The option the user picked, else by kind, never by id (Codex's reject option is
			// "cancel"): "no" is a rejection.
			kinds := []acp.PermissionOptionKind{acp.PermissionOptionKindRejectOnce, acp.PermissionOptionKindRejectAlways}
			if payload["approved"] == true {
				kinds = []acp.PermissionOptionKind{acp.PermissionOptionKindAllowOnce, acp.PermissionOptionKindAllowAlways}
			}
			o := picked(p.permission.Options, payload["optionId"])
			if o == nil {
				o = option(p.permission.Options, kinds)
			}
			if o != nil {
				res.Outcome = acp.NewRequestPermissionOutcomeSelected(o.OptionId)
			}
		}
		return Answer{Permission: &res}
	}
	// Declined, not cancelled: ACP's cancel is for a turn being stopped (Cancel answers those).
	var res acp.CreateElicitationResponse
	switch {
	case cancelled:
		res.Decline = &acp.CreateElicitationDecline{Action: "decline"}
	case p.url != nil: // consent to open it; what happens there is out of band
		res.Accept = &acp.CreateElicitationAccept{Action: "accept"}
	default:
		res.Accept = &acp.CreateElicitationAccept{Action: "accept", Content: content(payload, p.form.RequestedSchema)}
	}
	return Answer{Elicitation: &res}
}

// picked is the option whose id the answer names, if any.
func picked(options []acp.PermissionOption, id any) *acp.PermissionOption {
	for i := range options {
		if id == string(options[i].OptionId) {
			return &options[i]
		}
	}
	return nil
}

func option(options []acp.PermissionOption, kinds []acp.PermissionOptionKind) *acp.PermissionOption {
	for _, k := range kinds {
		for i := range options {
			if options[i].Kind == k {
				return &options[i]
			}
		}
	}
	return nil
}

// content types the form's values as ACP elicitation content (numbers by the schema).
func content(values map[string]any, schema acp.ElicitationSchema) map[string]acp.ElicitationContentValue {
	out := map[string]acp.ElicitationContentValue{}
	for k, v := range values {
		switch v := v.(type) {
		case string:
			out[k] = acp.NewElicitationContentValueString(v)
		case bool:
			out[k] = acp.NewElicitationContentValueBoolean(v)
		case float64:
			if schema.Properties[k].Integer != nil {
				out[k] = acp.NewElicitationContentValueInteger(int64(v))
			} else {
				out[k] = acp.NewElicitationContentValueNumber(v)
			}
		case []any:
			var s []string
			for _, x := range v {
				if x, ok := x.(string); ok {
					s = append(s, x)
				}
			}
			out[k] = acp.NewElicitationContentValueStringArray(s...)
		}
	}
	return out
}

// take removes and returns the open request with this id, if any.
// take removes and returns the open request id, if it is an app tool call (call) or not.
func (t *Translator) take(id string, call bool) *pending {
	for k, p := range t.pending {
		if p.interrupt.ID == id && (p.call != nil) == call {
			t.pending = append(t.pending[:k], t.pending[k+1:]...)
			return p
		}
	}
	return nil
}
