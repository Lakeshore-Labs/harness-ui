package server_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/server"
)

// fakeAgent is an ACP agent that takes MCP servers over ACP and opens sessions.
type fakeAgent struct{ acp.Agent }

func (fakeAgent) Initialize(context.Context, acp.InitializeRequest) (acp.InitializeResponse, error) {
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber,
		AgentCapabilities: acp.AgentCapabilities{McpCapabilities: acp.McpCapabilities{Acp: true}}}, nil
}

var sessions atomic.Int32

func (fakeAgent) NewSession(context.Context, acp.NewSessionRequest) (acp.NewSessionResponse, error) {
	return acp.NewSessionResponse{SessionId: acp.SessionId(fmt.Sprint("s", sessions.Add(1)))}, nil
}

// The MCP Apps route reaches the thread's own server by serverId: tools/list from the tools the
// server listed when the session opened, an app's resource, tools/call of a tool apps may call,
// and refusals for a tool the server hides from apps, an unknown server and an unknown thread.
func TestMCPAppsRoute(t *testing.T) {
	srv := mcp.NewServer(&mcp.Implementation{Name: "host"}, nil)
	hello := func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: "hello"}}}, nil, nil
	}
	mcp.AddTool(srv, &mcp.Tool{Name: "shown", Meta: mcp.Meta{"ui": map[string]any{"resourceUri": "ui://host/shown"}}}, hello)
	mcp.AddTool(srv, &mcp.Tool{Name: "model-only", Meta: mcp.Meta{"ui": map[string]any{"visibility": []any{"model"}}}}, hello)
	srv.AddResource(&mcp.Resource{URI: "ui://host/shown", MIMEType: "text/html;profile=mcp-app"}, func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{URI: "ui://host/shown", MIMEType: "text/html;profile=mcp-app", Text: "<p>app</p>"}}}, nil
	})
	connect := func(ctx context.Context) (*mcp.ClientSession, error) {
		ct, st := mcp.NewInMemoryTransports()
		if _, err := srv.Connect(ctx, st, nil); err != nil {
			return nil, err
		}
		return mcp.NewClient(&mcp.Implementation{Name: "bridge"}, nil).Connect(ctx, ct, nil)
	}
	names := []string{"host"} // the servers each thread opens with
	servers := func(ctx context.Context, _ string) (map[string]*mcp.ClientSession, error) {
		all := map[string]*mcp.ClientSession{}
		for _, n := range names {
			cs, err := connect(ctx)
			if err != nil {
				return nil, err
			}
			all[n] = cs
		}
		return all, nil
	}

	clientIn, agentOut := io.Pipe()
	agentIn, clientOut := io.Pipe()
	acp.NewAgentSideConnection(fakeAgent{}, agentOut, agentIn)
	a, err := agent.New(context.Background(), struct {
		io.Reader
		io.Writer
	}{clientIn, clientOut}, agent.Options{Cwd: "/", Open: func(ctx context.Context, id string) (agent.Session, error) {
		m, err := servers(ctx, id)
		return agent.Session{Servers: m}, err
	}})
	if err != nil {
		t.Fatal(err)
	}
	id, err := a.NewThread(context.Background(), agent.Open{})
	if err != nil {
		t.Fatal(err)
	}
	h := server.Handler(func(*http.Request) (*agent.Agent, error) { return a, nil }, server.Threads{})
	post := func(thread, body string) (int, string) {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("POST", "/threads/"+thread+"/mcp-apps", strings.NewReader(body)))
		return w.Code, w.Body.String()
	}

	if code, body := post(id, `{"method":"tools/list","params":{"serverId":"host"}}`); code != 200 || !strings.Contains(body, `"shown"`) || !strings.Contains(body, `"model-only"`) {
		t.Errorf("tools/list: %d %s", code, body)
	}
	code, body := post(id, `{"method":"mcp-apps/read-resource","params":{"serverId":"host","uri":"ui://host/shown"}}`)
	var app struct{ HTML string }
	if json.Unmarshal([]byte(body), &app); code != 200 || app.HTML != "<p>app</p>" {
		t.Errorf("read-resource: %d %s", code, body)
	}
	if code, body := post(id, `{"method":"tools/call","params":{"serverId":"host","name":"shown","arguments":{}}}`); code != 200 || !strings.Contains(body, "hello") {
		t.Errorf("tools/call shown: %d %s", code, body)
	}
	if code, _ := post(id, `{"method":"tools/call","params":{"serverId":"host","name":"model-only","arguments":{}}}`); code != http.StatusForbidden {
		t.Errorf("tools/call of a tool hidden from apps: %d, want 403", code)
	}
	// No serverId (a part restored from history): the thread's only server.
	if code, body := post(id, `{"method":"tools/call","params":{"name":"shown","arguments":{}}}`); code != 200 || !strings.Contains(body, "hello") {
		t.Errorf("tools/call without a serverId: %d %s", code, body)
	}
	if code, _ := post(id, `{"method":"tools/list","params":{"serverId":"other"}}`); code != http.StatusBadRequest {
		t.Errorf("an unknown server: %d, want 400", code)
	}
	// No serverId on a thread with two servers: refused, not guessed.
	names = []string{"host", "second"}
	two, err := a.NewThread(context.Background(), agent.Open{})
	if err != nil {
		t.Fatal(err)
	}
	if code, _ := post(two, `{"method":"tools/call","params":{"name":"shown","arguments":{}}}`); code != http.StatusBadRequest {
		t.Errorf("no serverId with two servers: %d, want 400", code)
	}
	if code, _ := post("nope", `{"method":"tools/list","params":{"serverId":"host"}}`); code != http.StatusNotFound {
		t.Errorf("an unknown thread: %d, want 404", code)
	}
}
