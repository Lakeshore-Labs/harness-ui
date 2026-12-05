package agent_test

import (
	"context"
	"encoding/json"
	"io"
	"sync"
	"testing"
	"time"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
	"github.com/google/jsonschema-go/jsonschema"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// askingAgent is an ACP agent whose turn calls the host's "greet" tool on the session's own MCP
// server, through the client (mcp/message), and keeps the tool's answer.
type askingAgent struct {
	acp.Agent // the rest: not called
	conn      *acp.AgentSideConnection
	mu        sync.Mutex
	server    acp.McpServerAcpId
	answer    string
}

func (f *askingAgent) Initialize(context.Context, acp.InitializeRequest) (acp.InitializeResponse, error) {
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber,
		AgentCapabilities: acp.AgentCapabilities{McpCapabilities: acp.McpCapabilities{Acp: true}}}, nil
}

func (f *askingAgent) NewSession(_ context.Context, r acp.NewSessionRequest) (acp.NewSessionResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range r.McpServers {
		if s.Acp != nil && s.Acp.Name == "host" {
			f.server = s.Acp.ServerId
		}
	}
	return acp.NewSessionResponse{SessionId: "s1"}, nil
}

func (f *askingAgent) Prompt(ctx context.Context, _ acp.PromptRequest) (acp.PromptResponse, error) {
	f.mu.Lock()
	server := f.server
	f.mu.Unlock()
	if _, err := f.conn.UnstableMessageMcp(ctx, acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "1", Method: "initialize",
		Params: map[string]json.RawMessage{"protocolVersion": json.RawMessage(`"2025-06-18"`), "clientInfo": json.RawMessage(`{"name":"agent","version":"0"}`), "capabilities": json.RawMessage(`{}`)}}); err != nil {
		return acp.PromptResponse{}, err
	}
	res, err := f.conn.UnstableMessageMcp(ctx, acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "2", Method: "tools/call",
		Params: map[string]json.RawMessage{"name": json.RawMessage(`"greet"`), "arguments": json.RawMessage(`{}`)}})
	if err != nil || res.Result == nil {
		return acp.PromptResponse{}, err
	}
	var out mcp.CallToolResult
	if err := json.Unmarshal(res.Result.Result, &out); err == nil && len(out.Content) > 0 {
		f.mu.Lock()
		f.answer = out.Content[0].(*mcp.TextContent).Text
		f.mu.Unlock()
	}
	return acp.PromptResponse{StopReason: acp.StopReasonEndTurn}, nil
}

// asks is the name the user gives, in "who" (a form with one string field).
var asks = &mcp.ElicitParams{Message: "Who are you?", Mode: "form",
	RequestedSchema: &jsonschema.Schema{Type: "object", Properties: map[string]*jsonschema.Schema{"name": {Type: "string"}}}}

func greeting(r *mcp.ElicitResult) string {
	if r == nil || r.Action != "accept" {
		return "declined"
	}
	name, _ := r.Content["name"].(string)
	return "hello " + name
}

// A host MCP server's question during a tool call is asked in the thread when the session's client
// uses agent.Elicit: the run ends on an input_required interrupt, the user's answer resumes it, and
// the tool gets that answer. In MCP 2026-07-28 the tool answers with input requests and is called
// again (multi round trip); before it, the server sends elicitation/create during the call.
func TestElicit(t *testing.T) {
	t.Run("multi round trip", func(t *testing.T) {
		elicited(t, "", func(_ context.Context, req *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, any, error) {
			if len(req.Params.InputResponses) == 0 {
				return &mcp.CallToolResult{InputRequests: mcp.InputRequestMap{"who": asks}, RequestState: "asked"}, nil, nil
			}
			r, _ := req.Params.InputResponses["who"].(*mcp.ElicitResult)
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: greeting(r)}}}, nil, nil
		})
	})
	t.Run("elicitation/create", func(t *testing.T) {
		elicited(t, "2025-11-25", func(ctx context.Context, req *mcp.CallToolRequest, _ struct{}) (*mcp.CallToolResult, any, error) {
			r, err := req.Session.Elicit(ctx, asks)
			if err != nil {
				return nil, nil, err
			}
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: greeting(r)}}}, nil, nil
		})
	})
}

// elicited runs a turn whose "greet" tool asks, answers "alice", and checks the tool got it.
// version is the MCP protocol the session's client asks for ("" for the latest).
func elicited(t *testing.T, version string, greet mcp.ToolHandlerFor[struct{}, any]) {
	srv := mcp.NewServer(&mcp.Implementation{Name: "host"}, nil)
	mcp.AddTool(srv, &mcp.Tool{Name: "greet"}, greet)
	open := func(ctx context.Context, _ string) (agent.Session, error) {
		ct, st := mcp.NewInMemoryTransports()
		if _, err := srv.Connect(ctx, st, nil); err != nil {
			return agent.Session{}, err
		}
		cs, err := mcp.NewClient(&mcp.Implementation{Name: "bridge"}, &mcp.ClientOptions{ElicitationHandler: agent.Elicit}).
			Connect(ctx, ct, &mcp.ClientSessionOptions{ProtocolVersion: version})
		return agent.Session{Servers: map[string]*mcp.ClientSession{"host": cs}}, err
	}

	fake := &askingAgent{}
	clientIn, agentOut := io.Pipe()
	agentIn, clientOut := io.Pipe()
	fake.conn = acp.NewAgentSideConnection(fake, agentOut, agentIn)
	a, err := agent.New(context.Background(), struct {
		io.Reader
		io.Writer
	}{clientIn, clientOut}, agent.Options{Cwd: "/", Open: open})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	id, err := a.NewThread(ctx, agent.Open{})
	if err != nil {
		t.Fatal(err)
	}
	finished := func(in types.RunAgentInput) *events.RunFinishedEvent {
		t.Helper()
		run, err := a.RunThread(ctx, id, in)
		if err != nil {
			t.Fatal(err)
		}
		for e := range run {
			if f, ok := e.(*events.RunFinishedEvent); ok {
				return f
			}
		}
		t.Fatal("the run did not finish")
		return nil
	}

	asked := finished(types.RunAgentInput{ThreadID: id, RunID: "r1", Messages: []types.Message{{ID: "u", Role: types.RoleUser, Content: "go"}}})
	if asked.Outcome == nil || len(asked.Outcome.Interrupts) != 1 || asked.Outcome.Interrupts[0].Message != "Who are you?" {
		t.Fatalf("first run's outcome %+v, want the server's question as an interrupt", asked.Outcome)
	}
	finished(types.RunAgentInput{ThreadID: id, RunID: "r2", Resume: []types.ResumeEntry{{InterruptID: asked.Outcome.Interrupts[0].ID,
		Status: types.ResumeStatusResolved, Payload: map[string]any{"name": "alice"}}}})
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if fake.answer != "hello alice" {
		t.Errorf("the tool answered %q, want hello alice", fake.answer)
	}
}

// Outside a call the bridge forwards there is no thread to ask in: cancelled.
func TestElicitOutsideCall(t *testing.T) {
	res, err := agent.Elicit(context.Background(), &mcp.ElicitRequest{Params: &mcp.ElicitParams{Message: "?"}})
	if err != nil || res.Action != "cancel" {
		t.Errorf("Elicit outside a call: %+v, %v; want cancel", res, err)
	}
}
