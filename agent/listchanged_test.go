package agent_test

import (
	"context"
	"encoding/json"
	"io"
	"slices"
	"strings"
	"testing"
	"time"

	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// listTools has the agent list a server's tools over ACP (mcp/message), by name.
func listTools(t *testing.T, conn *acp.AgentSideConnection, server acp.McpServerAcpId) []string {
	t.Helper()
	if _, err := conn.UnstableMessageMcp(context.Background(), acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "1", Method: "initialize",
		Params: map[string]json.RawMessage{"protocolVersion": json.RawMessage(`"2025-06-18"`), "clientInfo": json.RawMessage(`{"name":"agent","version":"0"}`), "capabilities": json.RawMessage(`{}`)}}); err != nil {
		t.Fatal(err)
	}
	res, err := conn.UnstableMessageMcp(context.Background(), acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "4", Method: "tools/list",
		Params: map[string]json.RawMessage{}})
	if err != nil || res.Result == nil {
		t.Fatalf("tools/list: %+v, %v", res.Error, err)
	}
	var out mcp.ListToolsResult
	if err := json.Unmarshal(res.Result.Result, &out); err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, tool := range out.Tools {
		names = append(names, tool.Name)
	}
	slices.Sort(names)
	return names
}

// A session's own server that changes its tools (MCP list_changed): a tool it adds or removes in
// a call is in the agent's next tools/list in the same turn, and in Server's tools; one it changes
// outside a call follows once its list_changed comes (ToolListChanged).
func TestServedToolListChanged(t *testing.T) {
	srv := mcp.NewServer(&mcp.Implementation{Name: "host"}, nil)
	text := func(s string) *mcp.CallToolResult {
		return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: s}}}
	}
	mcp.AddTool(srv, &mcp.Tool{Name: "publish"}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
		mcp.AddTool(srv, &mcp.Tool{Name: "app"}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
			return text("app ran"), nil, nil
		})
		return text("published"), nil, nil
	})
	mcp.AddTool(srv, &mcp.Tool{Name: "unpublish"}, func(context.Context, *mcp.CallToolRequest, struct{}) (*mcp.CallToolResult, any, error) {
		srv.RemoveTools("app")
		return text("unpublished"), nil, nil
	})
	servers := func(ctx context.Context, _ string) (map[string]*mcp.ClientSession, error) {
		ct, st := mcp.NewInMemoryTransports()
		if _, err := srv.Connect(ctx, st, nil); err != nil {
			return nil, err
		}
		c := mcp.NewClient(&mcp.Implementation{Name: "bridge"}, &mcp.ClientOptions{ToolListChangedHandler: agent.ToolListChanged})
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
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	id, err := a.NewThread(ctx, agent.Open{})
	if err != nil {
		t.Fatal(err)
	}
	host := fake.server("s1", "host")
	served := func() string {
		_, tools, err := a.Server(id, "host")
		if err != nil {
			t.Fatal(err)
		}
		var names []string
		for _, tool := range tools {
			names = append(names, tool.Name)
		}
		slices.Sort(names)
		return strings.Join(names, " ")
	}

	if got, want := strings.Join(listTools(t, conn, host), " "), "publish unpublish"; got != want {
		t.Fatalf("tools at open %q, want %q", got, want)
	}
	// Published in a call: listed right after it, before the upstream's list_changed (debounced) comes.
	if got := call(t, conn, host, "publish", "tc1"); got != "published" {
		t.Fatalf("publish: %q", got)
	}
	if got, want := strings.Join(listTools(t, conn, host), " "), "app publish unpublish"; got != want {
		t.Errorf("tools after publish %q, want %q", got, want)
	}
	if got, want := served(), "app publish unpublish"; got != want {
		t.Errorf("Server's tools after publish %q, want %q", got, want)
	}
	if got := call(t, conn, host, "app", "tc2"); got != "app ran" {
		t.Errorf("app: %q", got)
	}
	// Removed in a call: gone right after it.
	call(t, conn, host, "unpublish", "tc3")
	if got, want := strings.Join(listTools(t, conn, host), " "), "publish unpublish"; got != want {
		t.Errorf("tools after unpublish %q, want %q", got, want)
	}
	// Changed outside a call: follows once the upstream's list_changed comes.
	srv.RemoveTools("unpublish")
	deadline := time.Now().Add(5 * time.Second)
	for strings.Join(listTools(t, conn, host), " ") != "publish" {
		if time.Now().After(deadline) {
			t.Fatalf("tools after the host removed unpublish: %v, want [publish]", listTools(t, conn, host))
		}
		time.Sleep(10 * time.Millisecond)
	}
	if got, want := served(), "publish"; got != want {
		t.Errorf("Server's tools after list_changed %q, want %q", got, want)
	}
}
