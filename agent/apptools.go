package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/jsonrpc"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// appTools offers a session's app tools (AG-UI RunAgentInput.tools) to the agent as an MCP
// server on the ACP connection itself (ACP's "acp" MCP transport, mcp/message). The MCP SDK
// serves MCP; appTools only carries its messages: the agent's requests in, the responses and
// the notifications on the agent's subscriptions out.
type appTools struct {
	id   acp.McpServerAcpId
	name string // the host's name for the server
	acp  *acp.ClientSideConnection
	srv  *mcp.Server
	conn mcp.Connection // the client end of the server's in-memory connection
	call mcp.ToolHandler

	mu      sync.Mutex
	waiting map[jsonrpc.ID]chan *jsonrpc.Response // the agent's requests, by their MCP request id
	offered map[string]string                     // the tools offered: name -> the AG-UI tool as JSON

	upstream *mcp.ClientSession // a session's own server (Session.Servers) this serves, if any
	path     string             // where it is served over HTTP (httpTools), "" over ACP
	session  func() *session    // the session it serves, nil while session/new is open
	tools    []*mcp.Tool        // its tools, as it last listed them (under mu)
	relisted sync.Mutex         // orders relists
}

// listed are the upstream's tools as it last listed them.
func (p *appTools) listed() []*mcp.Tool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.tools
}

// servedUIs are a served server's tools, each with its UI (_meta.ui.resourceUri, "" for none).
func (p *appTools) servedUIs() map[string]string {
	uis := map[string]string{}
	for _, t := range p.listed() {
		uis[t.Name] = uiOf(t)
	}
	return uis
}

// uiOf is a tool's UI (MCP Apps: _meta.ui.resourceUri), "" for none.
func uiOf(t *mcp.Tool) string {
	ui, _ := t.Meta["ui"].(map[string]any)
	uri, _ := ui["resourceUri"].(string)
	return uri
}

func newAppTools(id acp.McpServerAcpId, impl *mcp.Implementation, instructions string, conn *acp.ClientSideConnection, call mcp.ToolHandler) (*appTools, error) {
	a := &appTools{id: id, name: impl.Name, acp: conn, call: call, waiting: map[jsonrpc.ID]chan *jsonrpc.Response{}, offered: map[string]string{}}
	// Tools from the start (offered before session/new or session/load); the agent subscribes to changes.
	a.srv = mcp.NewServer(impl, &mcp.ServerOptions{Instructions: instructions,
		Capabilities: &mcp.ServerCapabilities{Tools: &mcp.ToolCapabilities{ListChanged: true}}})
	client, server := mcp.NewInMemoryTransports()
	ctx := context.Background() // the server lives as long as the session
	if _, err := a.srv.Connect(ctx, server, nil); err != nil {
		return nil, err
	}
	c, err := client.Connect(ctx)
	if err != nil {
		return nil, err
	}
	a.conn = c
	go a.read()
	return a, nil
}

// close ends the server: its connection, so its reader returns, and the upstream it serves.
func (a *appTools) close() {
	for _, ss := range slices.Collect(a.srv.Sessions()) { // over HTTP: the agent's sessions with it
		ss.Close()
	}
	a.conn.Close()
	if a.upstream != nil {
		upstreams.Delete(a.upstream)
		a.upstream.Close()
	}
}

// upstreams is the server each served client is served by (*mcp.ClientSession → *appTools), for
// the go-sdk's client handlers, which it calls with the connection's ctx, not a call's: an
// elicitation/create (its session) and a tools list_changed.
var upstreams sync.Map

// server is how the agent is told about this MCP server (session/new, session/load).
func (a *appTools) server() acp.McpServer {
	return acp.McpServer{Acp: &acp.McpServerAcpInline{Name: a.name, ServerId: a.id}}
}

// offer makes tools the app's tools; the SDK tells the agent's subscriptions what changed.
func (a *appTools) offer(tools []types.Tool) error {
	want := map[string]string{}
	for i, t := range tools {
		if t.Parameters == nil { // a tool without parameters takes none (MCP: an object schema)
			t.Parameters = map[string]any{"type": "object"}
			tools[i] = t
		}
		if schema, _ := t.Parameters.(map[string]any); schema["type"] != "object" { // MCP requires an object schema
			return fmt.Errorf("%w: tool %q: parameters must be a JSON Schema of type object", ErrBadInput, t.Name)
		}
		raw, _ := json.Marshal(t)
		want[t.Name] = string(raw)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	for name := range a.offered {
		if _, ok := want[name]; !ok {
			a.srv.RemoveTools(name)
		}
	}
	for _, t := range tools {
		if a.offered[t.Name] != want[t.Name] {
			// AG-UI's Tool has no title, and its JSON Schema's title is the one a page can give that every client sends on
			// (react-ag-ui sends only name, description and parameters): the MCP tool's title, which an agent shows its
			// call by (MCP's display name).
			title, _ := t.Parameters.(map[string]any)["title"].(string)
			a.srv.AddTool(&mcp.Tool{Name: t.Name, Title: title, Description: t.Description, InputSchema: t.Parameters}, a.call)
		}
	}
	a.offered = want
	return nil
}

// names are the tools offered.
func (a *appTools) names() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return slices.Sorted(maps.Keys(a.offered))
}

// MetaSessionID and MetaToolCallID name, in the _meta of a call the bridge forwards to a session's
// own MCP server (Session.Servers), the session (thread) whose agent made it and the agent's ACP
// tool call id (MCP's _meta, for metadata of the sender's own; ACP: "Every operation carries its
// own ... request context"). Only the bridge sets them: what the agent sent under them is dropped.
const (
	MetaSessionID  = "harness-ui/sessionId"
	MetaToolCallID = "harness-ui/toolCallId"
)

// toolCallKey carries the agent's tool call id that an MCP request names on its ACP envelope
// (_meta toolCallId) to the tool's handler, in the MCP request's own _meta.
const toolCallKey = MetaToolCallID

type ctxKey int

const (
	sessionIDKey ctxKey = iota
	toolCallIDKey
	sessionKey // the *session, for Elicit
)

// SessionID is the session (thread) whose agent made the call, in the ctx of a call the bridge
// forwards to a session's own MCP server (Session.Servers); "" elsewhere.
func SessionID(ctx context.Context) string {
	id, _ := ctx.Value(sessionIDKey).(string)
	return id
}

// ToolCallID is the agent's ACP tool call id (toolCallId) of that call, "" if the agent named none.
func ToolCallID(ctx context.Context) string {
	id, _ := ctx.Value(toolCallIDKey).(string)
	return id
}

// withToolCall is the request's MCP params, with the agent's tool call id it names (toolCallKey)
// and none of the bridge's keys the agent put in them: only the bridge sets those. The id is the
// MCP-over-ACP RFD's toolCallId (agentclientprotocol.com/rfds/mcp-over-acp), read off the stream
// until acp-go-sdk decodes it.
func withToolCall(r acp.UnstableMessageMcpRequest, id string) map[string]json.RawMessage {
	var meta map[string]any
	json.Unmarshal(r.Params["_meta"], &meta)
	_, sid := meta[MetaSessionID]
	_, tid := meta[MetaToolCallID]
	if id == "" && !sid && !tid {
		return r.Params
	}
	if meta == nil {
		meta = map[string]any{}
	}
	delete(meta, MetaSessionID)
	delete(meta, MetaToolCallID)
	if id != "" {
		meta[toolCallKey] = id
	}
	params := maps.Clone(r.Params)
	params["_meta"], _ = json.Marshal(meta)
	return params
}

// forwardedMeta is the _meta of a request the bridge forwards to a session's own server: the
// agent's, less MCP's reserved keys (the agent's session's protocol, not the upstream's), with the
// session that made it (MetaSessionID) and the agent's tool call (MetaToolCallID, from withToolCall).
func forwardedMeta(in mcp.Meta, s *session) mcp.Meta {
	meta := maps.Clone(in)
	if meta == nil {
		meta = mcp.Meta{}
	}
	maps.DeleteFunc(meta, func(k string, _ any) bool { return strings.HasPrefix(k, "io.modelcontextprotocol/") })
	if s != nil {
		meta[MetaSessionID] = string(s.id)
	}
	return meta
}

// handle passes the agent's MCP request to the server and returns its response.
func (a *appTools) handle(ctx context.Context, r acp.UnstableMessageMcpRequest, toolCallID string) (acp.UnstableMessageMcpResponse, error) {
	id, err := jsonrpc.MakeID(string(r.RequestId))
	if err != nil {
		return acp.UnstableMessageMcpResponse{}, err
	}
	var params json.RawMessage
	if r.Params != nil {
		// Not json.Marshal, which HTML-escapes the arguments' text (< as \u003c) on the way.
		var b bytes.Buffer
		e := json.NewEncoder(&b)
		e.SetEscapeHTML(false)
		e.Encode(withToolCall(r, toolCallID))
		params = bytes.TrimSuffix(b.Bytes(), []byte("\n"))
	}
	ch := make(chan *jsonrpc.Response, 1)
	a.mu.Lock()
	a.waiting[id] = ch
	a.mu.Unlock()
	if err := a.conn.Write(ctx, &jsonrpc.Request{ID: id, Method: r.Method, Params: params}); err != nil {
		a.mu.Lock()
		delete(a.waiting, id)
		a.mu.Unlock()
		return acp.UnstableMessageMcpResponse{}, err
	}
	select {
	case res := <-ch:
		if res.Error == nil {
			return acp.UnstableMessageMcpResponse{Result: &acp.UnstableMessageMcpResult{Result: res.Result}}, nil
		}
		e := acp.UnstableMcpError{Code: -32603, Message: res.Error.Error()}
		if we := (*jsonrpc.Error)(nil); errors.As(res.Error, &we) {
			e = acp.UnstableMcpError{Code: int(we.Code), Message: we.Message, Data: we.Data}
		}
		return acp.UnstableMessageMcpResponse{Error: &acp.UnstableMessageMcpError{Error: e}}, nil
	case <-ctx.Done(): // the agent withdrew the request: so does the server
		a.mu.Lock()
		delete(a.waiting, id)
		a.mu.Unlock()
		cancel, _ := json.Marshal(map[string]any{"requestId": id.Raw()})
		a.conn.Write(context.Background(), &jsonrpc.Request{Method: "notifications/cancelled", Params: cancel})
		return acp.UnstableMessageMcpResponse{}, ctx.Err()
	}
}

// read delivers the server's responses, and forwards its notifications on a subscription
// (subscriptions/listen) to the agent. ACP carries a notification only within an active MCP
// request (requestId), so a notification outside one (an older MCP version's list_changed)
// cannot reach the agent: such an agent sees only the tools it listed.
// ponytail: other notifications (progress, logging) are dropped; forward them when one matters.
func (a *appTools) read() {
	for {
		msg, err := a.conn.Read(context.Background())
		if err != nil {
			return
		}
		switch m := msg.(type) {
		case *jsonrpc.Response:
			a.mu.Lock()
			ch := a.waiting[m.ID]
			delete(a.waiting, m.ID)
			a.mu.Unlock()
			if ch != nil {
				ch <- m
			}
		case *jsonrpc.Request:
			var params map[string]json.RawMessage
			var meta map[string]any
			json.Unmarshal(m.Params, &params)
			json.Unmarshal(params["_meta"], &meta)
			if sub, ok := meta[mcp.MetaKeySubscriptionID].(string); ok && !m.IsCall() {
				a.acp.UnstableMessageMcp(context.Background(), acp.UnstableMessageMcpNotification{
					ServerId: a.id, RequestId: acp.UnstableMcpRequestId(sub), Method: m.Method, Params: params})
			}
		}
	}
}

// newServed serves a session's own MCP server (upstream) to the agent over the same transport as
// the app's tools, forwarding what the agent asks of it: its instructions (in server/discover), its
// tools as declared (title, schemas, annotations, _meta) and its resources; a call's whole result
// comes back (content, structuredContent, _meta). A tool with a UI (_meta.ui.resourceUri) shows it
// on the agent's tool call. Its tools follow the upstream's when its client's
// ToolListChangedHandler is ToolListChanged, and after each call when it advertises
// tools.listChanged. Not forwarded: prompts, resource templates and subscriptions, the upstream's
// resources list_changed and progress notifications, and requests the upstream makes of its client
// (sampling, elicitation, roots), which the upstream's own client refuses. On an error, upstream is
// closed.
func newServed(ctx context.Context, id acp.McpServerAcpId, name string, upstream *mcp.ClientSession, conn *acp.ClientSideConnection, session func() *session) (*appTools, error) {
	var instructions string
	if init := upstream.InitializeResult(); init != nil {
		instructions = init.Instructions
	}
	p, err := newAppTools(id, &mcp.Implementation{Name: name, Version: "served"}, instructions, conn, nil)
	if err != nil {
		upstream.Close()
		return nil, err
	}
	p.upstream, p.session = upstream, session
	upstreams.Store(upstream, p) // for the client's handlers (Elicit, ToolListChanged)
	if _, err := p.relist(ctx); err != nil {
		p.close()
		return nil, err
	}
	for res, err := range upstream.Resources(ctx, nil) {
		if err != nil { // a server without resources
			break
		}
		p.srv.AddResource(res, func(ctx context.Context, r *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
			params := *r.Params
			params.Meta = forwardedMeta(r.Params.Meta, session())
			return upstream.ReadResource(ctx, &params)
		})
	}
	return p, nil
}

// forward is the served tool t's handler: the agent's call goes to the upstream, as the session's.
func (p *appTools) forward(t *mcp.Tool) mcp.ToolHandler {
	uri := uiOf(t)
	return func(ctx context.Context, r *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		agentID, _ := r.Params.Meta[toolCallKey].(string)
		s := p.session()
		if s != nil {
			ctx = context.WithValue(context.WithValue(context.WithValue(ctx, sessionIDKey, string(s.id)), toolCallIDKey, agentID), sessionKey, s)
		}
		res, err := p.upstream.CallTool(ctx, &mcp.CallToolParams{Name: r.Params.Name, Arguments: r.Params.Arguments, Meta: forwardedMeta(r.Params.Meta, s)})
		if err == nil && uri != "" && s != nil {
			// The upstream's result as it answered: once this returns, the SDK annotates res for
			// the agent (SEP-2575: resultType, the bridge's serverInfo).
			result, _ := json.Marshal(res)
			s.mcpApp(p.name, r.Params.Name, agentID, json.RawMessage(r.Params.Arguments), uri, json.RawMessage(result))
		}
		// An upstream that may change its tools may have changed them in this call. Its
		// list_changed comes after a delay (the go-sdk debounces it), likely after this result,
		// so the tools are listed again here: the agent's next tools/list has them.
		if init := p.upstream.InitializeResult(); init != nil && init.Capabilities != nil && init.Capabilities.Tools != nil && init.Capabilities.Tools.ListChanged {
			if changed, err := p.relist(ctx); err == nil && changed {
				p.retell()
			}
		}
		return res, err
	}
}

// relist makes the served tools the upstream's as it lists them now: a new or changed tool is
// added and a gone one removed, and the SDK tells the agent's subscriptions (list_changed). It
// reports whether any changed.
func (p *appTools) relist(ctx context.Context) (bool, error) {
	p.relisted.Lock()
	defer p.relisted.Unlock()
	var tools []*mcp.Tool
	for t, err := range p.upstream.Tools(ctx, nil) {
		if err != nil {
			return false, err
		}
		tools = append(tools, t)
	}
	had := map[string]string{}
	for _, t := range p.listed() {
		b, _ := json.Marshal(t)
		had[t.Name] = string(b)
	}
	changed := false
	for _, t := range tools {
		b, _ := json.Marshal(t)
		if had[t.Name] != string(b) {
			p.srv.AddTool(t, p.forward(t))
			changed = true
		}
		delete(had, t.Name)
	}
	if len(had) > 0 {
		p.srv.RemoveTools(slices.Collect(maps.Keys(had))...)
		changed = true
	}
	p.mu.Lock()
	p.tools = tools
	p.mu.Unlock()
	return changed, nil
}

// retell tells the session's translator the served tools (it links the agent's reports of its
// calls of them to the calls, and shows their UIs).
func (p *appTools) retell() {
	if s := p.session(); s != nil {
		s.mu.Lock()
		s.tr.ServedTools(p.name, p.servedUIs())
		s.mu.Unlock()
	}
}

// ToolListChanged is the ToolListChangedHandler for a session's own MCP clients (Session.Servers):
// the tools served to the agent become the server's as it lists them now, and the agent is told
// (list_changed on its subscription).
func ToolListChanged(ctx context.Context, r *mcp.ToolListChangedRequest) {
	v, ok := upstreams.Load(r.Session)
	if !ok {
		return
	}
	p := v.(*appTools)
	if changed, err := p.relist(ctx); err == nil && changed {
		p.retell()
	}
}

// Elicit is the ElicitationHandler for a session's own MCP clients (Session.Servers): a server's
// question (a multi round-trip input request, or an elicitation/create) is asked in its session's
// thread, during a turn, and the user's answer returned. Otherwise (no session, no turn) cancelled.
func Elicit(ctx context.Context, r *mcp.ElicitRequest) (*mcp.ElicitResult, error) {
	s, _ := ctx.Value(sessionKey).(*session)                // a multi round-trip input request: the call's ctx
	if p, ok := upstreams.Load(r.Session); s == nil && ok { // an elicitation/create: by its client
		s = p.(*appTools).session()
	}
	if s == nil {
		return &mcp.ElicitResult{Action: "cancel"}, nil
	}
	if r.Params == nil {
		return &mcp.ElicitResult{Action: "cancel"}, nil
	}
	params := map[string]any{} // MCP's params, scoped to the session as ACP's are
	b, err := json.Marshal(r.Params)
	if err == nil {
		err = json.Unmarshal(b, &params)
	}
	if err != nil {
		return nil, fmt.Errorf("elicitation params: %w", err)
	}
	params["sessionId"] = string(s.id)
	raw, _ := json.Marshal(params)
	var res acp.CreateElicitationResponse
	if r.Params.Mode == "url" {
		var u acp.CreateElicitationUrl
		if err := json.Unmarshal(raw, &u); err != nil {
			return nil, err
		}
		res = s.elicitation(ctx, func() (string, []events.Event) { return s.tr.URLElicitation(u) })
	} else {
		var f acp.CreateElicitationForm
		if err := json.Unmarshal(raw, &f); err != nil {
			return nil, err
		}
		f.Mode = "form"
		res = s.elicitation(ctx, func() (string, []events.Event) { return s.tr.Elicitation(f) })
	}
	if b, err = json.Marshal(res); err != nil {
		return nil, err
	}
	var out mcp.ElicitResult
	return &out, json.Unmarshal(b, &out)
}
