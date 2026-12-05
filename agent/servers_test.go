package agent_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// fakeAgent is an ACP agent that reaches MCP servers over ACP and opens, loads and closes
// sessions; it keeps the servers each open announced.
type fakeAgent struct {
	acp.Agent // the rest: not called
	mu        sync.Mutex
	announced map[acp.SessionId][]acp.McpServer
}

func (f *fakeAgent) Initialize(context.Context, acp.InitializeRequest) (acp.InitializeResponse, error) {
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber, AgentCapabilities: acp.AgentCapabilities{
		LoadSession: true, McpCapabilities: acp.McpCapabilities{Acp: true},
		SessionCapabilities: acp.SessionCapabilities{Close: &acp.SessionCloseCapabilities{}}}}, nil
}

func (f *fakeAgent) NewSession(_ context.Context, r acp.NewSessionRequest) (acp.NewSessionResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.announced["s1"] = r.McpServers
	return acp.NewSessionResponse{SessionId: "s1"}, nil
}

func (f *fakeAgent) LoadSession(_ context.Context, r acp.LoadSessionRequest) (acp.LoadSessionResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.announced[r.SessionId] = r.McpServers
	return acp.LoadSessionResponse{}, nil
}

func (f *fakeAgent) CloseSession(context.Context, acp.CloseSessionRequest) (acp.CloseSessionResponse, error) {
	return acp.CloseSessionResponse{}, nil
}

// server is the id of the session's server the open announced under name.
func (f *fakeAgent) server(id acp.SessionId, name string) acp.McpServerAcpId {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range f.announced[id] {
		if s.Acp != nil && s.Acp.Name == name {
			return s.Acp.ServerId
		}
	}
	return ""
}

// rfdAgent sends an mcp/message's tool call as the MCP-over-ACP RFD does, the request's toolCallId,
// which acp-go-sdk v0.20.0 can't: the helpers below set it on the envelope's _meta, moved here.
type rfdAgent struct{ w io.Writer }

func (r rfdAgent) Write(p []byte) (int, error) {
	var m map[string]any
	if json.Unmarshal(p, &m) == nil && m["method"] == "mcp/message" {
		params, _ := m["params"].(map[string]any)
		if meta, _ := params["_meta"].(map[string]any); meta["toolCallId"] != nil {
			params["sessionId"], params["toolCallId"] = "s1", meta["toolCallId"]
			delete(params, "_meta")
			b, _ := json.Marshal(m)
			if _, err := r.w.Write(append(b, '\n')); err != nil {
				return 0, err
			}
			return len(p), nil
		}
	}
	return r.w.Write(p)
}

// mcpCall has the agent send an MCP request (params as JSON) to a server over ACP (mcp/message),
// naming toolCallID (the RFD's toolCallId) unless it is "".
func mcpCall(t *testing.T, conn *acp.AgentSideConnection, server acp.McpServerAcpId, method, params, toolCallID string) {
	t.Helper()
	ctx := context.Background()
	if _, err := conn.UnstableMessageMcp(ctx, acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "1", Method: "initialize",
		Params: map[string]json.RawMessage{"protocolVersion": json.RawMessage(`"2025-06-18"`), "clientInfo": json.RawMessage(`{"name":"agent","version":"0"}`), "capabilities": json.RawMessage(`{}`)}}); err != nil {
		t.Fatal(err)
	}
	var p map[string]json.RawMessage
	json.Unmarshal([]byte(params), &p)
	r := acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "3", Method: method, Params: p}
	if toolCallID != "" {
		r.Meta.Set("toolCallId", toolCallID)
	}
	if res, err := conn.UnstableMessageMcp(ctx, r); err != nil || res.Result == nil {
		t.Fatalf("%s: %+v, %v", method, res, err)
	}
}

// call has the agent call a tool on a server over ACP (mcp/message), as tool call toolCallID (the
// RFD's toolCallId).
func call(t *testing.T, conn *acp.AgentSideConnection, server acp.McpServerAcpId, tool, toolCallID string) string {
	t.Helper()
	ctx := context.Background()
	if _, err := conn.UnstableMessageMcp(ctx, acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "1", Method: "initialize",
		Params: map[string]json.RawMessage{"protocolVersion": json.RawMessage(`"2025-06-18"`), "clientInfo": json.RawMessage(`{"name":"agent","version":"0"}`), "capabilities": json.RawMessage(`{}`)}}); err != nil {
		t.Fatal(err)
	}
	r := acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "2", Method: "tools/call",
		Params: map[string]json.RawMessage{"name": json.RawMessage(`"` + tool + `"`), "arguments": json.RawMessage(`{}`)}}
	r.Meta.Set("toolCallId", toolCallID)
	res, err := conn.UnstableMessageMcp(ctx, r)
	if err != nil || res.Result == nil {
		t.Fatalf("tools/call: %+v, %v", res, err)
	}
	var out mcp.CallToolResult
	if err := json.Unmarshal(res.Result.Result, &out); err != nil || len(out.Content) == 0 {
		t.Fatalf("tools/call result %s: %v", res.Result.Result, err)
	}
	return out.Content[0].(*mcp.TextContent).Text
}

type memberKey struct{}

// A session's own MCP servers (Session.Servers, from Options.Open): made for each open with the opening request's
// ctx, so a reopen by another member gets theirs; a call's ctx names the session and the agent's
// tool call, and so does its _meta, for a server whose handlers don't see that ctx; closing the
// session closes them; a factory error refuses the open.
func TestServers(t *testing.T) {
	// The host's server: its tool answers with the member its connection was made for, and it tells the model
	// how to use it.
	const told = "Call who before you greet anyone."
	srv := mcp.NewServer(&mcp.Implementation{Name: "host"}, &mcp.ServerOptions{Instructions: told})
	var mu sync.Mutex
	var handled []string // what each call's _meta named, as the host's server's handler sees it
	var read []string    // and each resources/read's
	srv.AddResource(&mcp.Resource{URI: "res://x", Name: "x"}, func(_ context.Context, r *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		sid, _ := r.Params.Meta[agent.MetaSessionID].(string)
		tid, _ := r.Params.Meta[agent.MetaToolCallID].(string)
		mu.Lock()
		read = append(read, sid+"/"+tid)
		mu.Unlock()
		return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{URI: "res://x", Text: "x"}}}, nil
	})
	mcp.AddTool(srv, &mcp.Tool{Name: "who"}, func(ctx context.Context, r *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, any, error) {
		sid, _ := r.Params.Meta[agent.MetaSessionID].(string)
		tid, _ := r.Params.Meta[agent.MetaToolCallID].(string)
		mu.Lock()
		handled = append(handled, sid+"/"+tid)
		mu.Unlock()
		m, _ := ctx.Value(memberKey{}).(string)
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: m}}}, nil, nil
	})
	var opened []string               // the factory's calls: member and session id
	var forwarded []string            // what the bridge's ctx named on each forwarded call
	var sessions []*mcp.ServerSession // the server's end of each, closed when the bridge closes them
	servers := func(ctx context.Context, sessionID string) (map[string]*mcp.ClientSession, error) {
		m, _ := ctx.Value(memberKey{}).(string)
		mu.Lock()
		opened = append(opened, m+"@"+sessionID)
		mu.Unlock()
		if m == "" {
			return nil, errors.New("no member")
		}
		ct, st := mcp.NewInMemoryTransports()
		ss, err := srv.Connect(ctx, st, nil)
		if err != nil {
			return nil, err
		}
		mu.Lock()
		sessions = append(sessions, ss)
		mu.Unlock()
		c := mcp.NewClient(&mcp.Implementation{Name: "bridge"}, nil)
		c.AddSendingMiddleware(func(next mcp.MethodHandler) mcp.MethodHandler {
			return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
				if method == "tools/call" {
					mu.Lock()
					forwarded = append(forwarded, agent.SessionID(ctx)+"/"+agent.ToolCallID(ctx))
					mu.Unlock()
				}
				return next(ctx, method, req)
			}
		})
		cs, err := c.Connect(ctx, ct, nil)
		if err != nil {
			return nil, err
		}
		return map[string]*mcp.ClientSession{"host": cs}, nil
	}

	fake := &fakeAgent{announced: map[acp.SessionId][]acp.McpServer{}}
	clientIn, agentOut := io.Pipe()
	agentIn, clientOut := io.Pipe()
	conn := acp.NewAgentSideConnection(fake, rfdAgent{agentOut}, agentIn)
	a, err := agent.New(context.Background(), struct {
		io.Reader
		io.Writer
	}{clientIn, clientOut}, agent.Options{Cwd: "/", Open: opener(servers)})
	if err != nil {
		t.Fatal(err)
	}
	as := func(member string) context.Context {
		ctx, cancel := context.WithCancel(context.WithValue(context.Background(), memberKey{}, member))
		t.Cleanup(cancel)
		return ctx
	}

	// Opened by alice: her server, and the call's ctx names the session and the tool call.
	id, err := a.NewThread(as("alice"), agent.Open{})
	if err != nil {
		t.Fatal(err)
	}
	// The agent's initialize is answered with the host server's instructions, which it may give its model.
	init, err := conn.UnstableMessageMcp(context.Background(), acp.UnstableMessageMcpRequest{ServerId: fake.server("s1", "host"), RequestId: "2", Method: "initialize",
		Params: map[string]json.RawMessage{"protocolVersion": json.RawMessage(`"2025-06-18"`), "clientInfo": json.RawMessage(`{"name":"agent","version":"0"}`), "capabilities": json.RawMessage(`{}`)}})
	var initialized struct{ Instructions string }
	if err != nil || init.Result == nil || json.Unmarshal(init.Result.Result, &initialized) != nil || initialized.Instructions != told {
		t.Errorf("the served server's initialize: %+v, %v; want the host server's instructions, %q", initialized, err, told)
	}
	if got := call(t, conn, fake.server("s1", "host"), "who", "tc1"); got != "alice" {
		t.Errorf("the tool's handler saw member %q, want alice", got)
	}
	// The agent can't set the bridge's keys: faked in its _meta, with no tool call on the envelope,
	// and on a resources/read.
	mcpCall(t, conn, fake.server("s1", "host"), "tools/call", `{"name":"who","arguments":{},"_meta":{"harness-ui/sessionId":"EVIL","harness-ui/toolCallId":"EVIL"}}`, "")
	mcpCall(t, conn, fake.server("s1", "host"), "resources/read", `{"uri":"res://x","_meta":{"harness-ui/sessionId":"EVIL"}}`, "tc4")
	if cs, tools, err := a.Server(id, "host"); err != nil || cs == nil || len(tools) == 0 || tools[0].Name != "who" {
		t.Errorf("Server(%s, host) = %v, %v, %v; want its session and its tools as listed at open", id, cs, tools, err)
	}

	// Closed: the bridge closes her server. Reopened by bob: the factory again, his own server.
	if err := a.Close(context.Background(), id); err != nil {
		t.Fatal(err)
	}
	closed := make(chan error, 1)
	go func() { closed <- sessions[0].Wait() }()
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("closing the session left its server open")
	}
	if _, err := a.Thread(as("bob"), id, agent.Open{}); err != nil {
		t.Fatal(err)
	}
	if got := call(t, conn, fake.server("s1", "host"), "who", "tc2"); got != "bob" {
		t.Errorf("after bob's reopen the tool's handler saw member %q, want bob", got)
	}
	// An MCP 2026-07-28 agent sends server/discover in place of initialize, as Pi Durable does: it is answered
	// with the host server's instructions too.
	discover := acp.UnstableMessageMcpRequest{ServerId: fake.server("s1", "host"), RequestId: "4", Method: "server/discover",
		Params: map[string]json.RawMessage{"_meta": json.RawMessage(`{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"agent","version":"0"}}`)}}
	discovered, err := conn.UnstableMessageMcp(context.Background(), discover)
	var described struct{ Instructions string }
	if err != nil || discovered.Result == nil || json.Unmarshal(discovered.Result.Result, &described) != nil || described.Instructions != told {
		t.Errorf("the served server's server/discover: %+v, %v; want the host server's instructions, %q", discovered.Result, err, told)
	}

	// No member: the factory's error refuses the open, and goes to the caller.
	if err := a.Close(context.Background(), id); err != nil {
		t.Fatal(err)
	}
	if _, err := a.Thread(as(""), id, agent.Open{}); err == nil || !strings.Contains(err.Error(), "no member") {
		t.Errorf("open without a member: %v, want the factory's error", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if got, want := strings.Join(opened, " "), "alice@ bob@s1 @s1"; got != want {
		t.Errorf("factory calls %q, want %q", got, want)
	}
	if got, want := strings.Join(forwarded, " "), "s1/tc1 s1/ s1/tc2"; got != want {
		t.Errorf("forwarded calls' ctx %q, want %q", got, want)
	}
	// An in-memory server's handlers run on its connection's ctx, so the call's _meta names them.
	if got, want := strings.Join(handled, " "), "s1/tc1 s1/ s1/tc2"; got != want {
		t.Errorf("forwarded calls' _meta %q, want %q", got, want)
	}
	if got, want := strings.Join(read, " "), "s1/tc4"; got != want {
		t.Errorf("forwarded resources/read's _meta %q, want %q", got, want)
	}
}
