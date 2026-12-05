package agent_test

import (
	"context"
	"encoding/json"
	"io"
	"sync"
	"testing"
	"time"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// listingAgent lists the app's MCP tools when prompted.
type listingAgent struct {
	acp.Agent
	conn   *acp.AgentSideConnection
	mu     sync.Mutex
	server acp.McpServerAcpId
	tools  []*mcp.Tool
}

func (f *listingAgent) Initialize(context.Context, acp.InitializeRequest) (acp.InitializeResponse, error) {
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber,
		AgentCapabilities: acp.AgentCapabilities{McpCapabilities: acp.McpCapabilities{Acp: true}}}, nil
}

func (f *listingAgent) NewSession(_ context.Context, r acp.NewSessionRequest) (acp.NewSessionResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range r.McpServers {
		if s.Acp != nil && s.Acp.Name == "web" {
			f.server = s.Acp.ServerId
		}
	}
	return acp.NewSessionResponse{SessionId: "s1"}, nil
}

func (f *listingAgent) Prompt(ctx context.Context, _ acp.PromptRequest) (acp.PromptResponse, error) {
	f.mu.Lock()
	server := f.server
	f.mu.Unlock()
	if _, err := f.conn.UnstableMessageMcp(ctx, acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "init", Method: "initialize",
		Params: map[string]json.RawMessage{"protocolVersion": json.RawMessage(`"2025-06-18"`), "clientInfo": json.RawMessage(`{"name":"agent","version":"0"}`), "capabilities": json.RawMessage(`{}`)}}); err != nil {
		return acp.PromptResponse{}, err
	}
	res, err := f.conn.UnstableMessageMcp(ctx, acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "list", Method: "tools/list", Params: map[string]json.RawMessage{}})
	if err != nil {
		return acp.PromptResponse{}, err
	}
	var listed mcp.ListToolsResult
	if res.Result != nil {
		json.Unmarshal(res.Result.Result, &listed)
	}
	f.mu.Lock()
	f.tools = listed.Tools
	f.mu.Unlock()
	return acp.PromptResponse{StopReason: acp.StopReasonEndTurn}, nil
}

// A page tool's JSON Schema title (the page's name for it: "Page snapshot") is its MCP tool's title, which the agent
// shows its call and asks about it by (MCP's display name); a tool without one has none.
func TestAppToolTitle(t *testing.T) {
	fake := &listingAgent{}
	clientIn, agentOut := io.Pipe()
	agentIn, clientOut := io.Pipe()
	fake.conn = acp.NewAgentSideConnection(fake, agentOut, agentIn)
	a, err := agent.New(context.Background(), struct {
		io.Reader
		io.Writer
	}{clientIn, clientOut}, agent.Options{Cwd: "/", AppTools: &mcp.Implementation{Name: "web", Version: "test"}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	tools := []types.Tool{
		{Name: "browser_snapshot", Description: "snapshot", Parameters: map[string]any{"type": "object", "title": "Page snapshot"}},
		{Name: "plain", Description: "no title", Parameters: map[string]any{"type": "object"}},
	}
	id, err := a.NewThread(ctx, agent.Open{Tools: tools})
	if err != nil {
		t.Fatal(err)
	}
	r, err := a.RunThread(ctx, id, types.RunAgentInput{ThreadID: id, RunID: "r1", Tools: tools, Messages: []types.Message{{ID: "u", Role: types.RoleUser, Content: "go"}}})
	if err != nil {
		t.Fatal(err)
	}
	for range r {
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	titles := map[string]string{}
	for _, tool := range fake.tools {
		titles[tool.Name] = tool.Title
	}
	if len(titles) != 2 || titles["browser_snapshot"] != "Page snapshot" || titles["plain"] != "" {
		t.Fatalf("titles %v, want browser_snapshot: Page snapshot, plain: none", titles)
	}
}
