package agent_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/internal/agui"
)

// parallelAgent is an ACP agent whose turn reports several calls of the app's "pick" tool at once
// (ACP tool_call, named as Claude names MCP tools, no _meta), then makes their MCP calls, each
// gap after the one before, and keeps the app's answers.
type parallelAgent struct {
	acp.Agent // the rest: not called
	conn      *acp.AgentSideConnection
	calls     int
	gap       time.Duration
	mu        sync.Mutex
	server    acp.McpServerAcpId
	called    map[string]bool                // the calls whose MCP request the agent has sent, by tool call id
	answers   map[string]string              // the app's answers, by tool call id
	results   map[string]*mcp.CallToolResult // and their whole results, when kept
	ended     bool                           // the turn's prompt returned
}

func (f *parallelAgent) Initialize(context.Context, acp.InitializeRequest) (acp.InitializeResponse, error) {
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber,
		AgentCapabilities: acp.AgentCapabilities{McpCapabilities: acp.McpCapabilities{Acp: true}}}, nil
}

func (f *parallelAgent) NewSession(_ context.Context, r acp.NewSessionRequest) (acp.NewSessionResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range r.McpServers {
		if s.Acp != nil && s.Acp.Name == "web" {
			f.server = s.Acp.ServerId
		}
	}
	return acp.NewSessionResponse{SessionId: "s1"}, nil
}

func (f *parallelAgent) Prompt(ctx context.Context, _ acp.PromptRequest) (acp.PromptResponse, error) {
	defer func() { f.mu.Lock(); f.ended = true; f.mu.Unlock() }()
	f.mu.Lock()
	server := f.server
	f.mu.Unlock()
	if _, err := f.conn.UnstableMessageMcp(ctx, acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "init", Method: "initialize",
		Params: map[string]json.RawMessage{"protocolVersion": json.RawMessage(`"2025-06-18"`), "clientInfo": json.RawMessage(`{"name":"agent","version":"0"}`), "capabilities": json.RawMessage(`{}`)}}); err != nil {
		return acp.PromptResponse{}, err
	}
	name := "mcp__web__pick"
	for i := 1; i <= f.calls; i++ {
		if err := f.conn.SessionUpdate(ctx, acp.SessionNotification{SessionId: "s1", Update: acp.SessionUpdate{ToolCall: &acp.SessionUpdateToolCall{
			ToolCallId: acp.ToolCallId(fmt.Sprintf("call-%d", i)), Name: &name, Title: name, Status: acp.ToolCallStatusPending,
			RawInput: json.RawMessage(fmt.Sprintf(`{"n":%d}`, i))}}}); err != nil {
			return acp.PromptResponse{}, err
		}
	}
	var wg sync.WaitGroup
	for i := 1; i <= f.calls; i++ {
		id := fmt.Sprintf("call-%d", i)
		f.mu.Lock()
		f.called[id] = true // before the request goes: the page may see the call as soon as it does
		f.mu.Unlock()
		wg.Go(func() {
			res, err := f.conn.UnstableMessageMcp(ctx, acp.UnstableMessageMcpRequest{ServerId: server, RequestId: acp.UnstableMcpRequestId(id), Method: "tools/call",
				Params: map[string]json.RawMessage{"name": json.RawMessage(`"pick"`), "arguments": json.RawMessage(fmt.Sprintf(`{"n":%d}`, i))}})
			if err != nil || res.Result == nil {
				return
			}
			var out mcp.CallToolResult
			if json.Unmarshal(res.Result.Result, &out) == nil && len(out.Content) > 0 {
				f.mu.Lock()
				if text, ok := out.Content[0].(*mcp.TextContent); ok {
					f.answers[id] = text.Text
				}
				if f.results != nil {
					f.results[id] = &out
				}
				f.mu.Unlock()
			}
		})
		time.Sleep(f.gap)
	}
	wg.Wait()
	return acp.PromptResponse{StopReason: acp.StopReasonEndTurn}, nil
}

// The page sees an app call only once the agent has made it (its MCP tools/call), and every call it
// is shown without a result is named as pending, so a page that runs each call it is shown (as
// react-ag-ui does) answers every call the agent waits on and the turn ends: whether the agent's
// calls come a moment apart (the later one after the run finished: the next pause), together, or
// alone. The page answers in the order it sees them, over as many runs as the bridge needs.
func TestParallelAppToolCalls(t *testing.T) {
	for _, c := range []struct {
		name  string
		calls int
		gap   time.Duration
	}{
		{"two apart", 2, 300 * time.Millisecond},
		{"two together", 2, 0},
		{"one", 1, 0},
	} {
		t.Run(c.name, func(t *testing.T) { parallelCalls(t, c.calls, c.gap) })
	}
}

func parallelCalls(t *testing.T, calls int, gap time.Duration) {
	fake := &parallelAgent{calls: calls, gap: gap, called: map[string]bool{}, answers: map[string]string{}}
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
	tools := []types.Tool{{Name: "pick", Description: "picks", Parameters: map[string]any{"type": "object"}}}
	id, err := a.NewThread(ctx, agent.Open{Tools: tools})
	if err != nil {
		t.Fatal(err)
	}

	messages := []types.Message{{ID: "u", Role: types.RoleUser, Content: "go"}}
	shown := map[string]bool{}    // tool calls the page was shown, by id
	answered := map[string]bool{} // and those it has a result for (its own, or the agent's)
	for n := 1; ; n++ {
		if n > 10 {
			t.Fatal("the turn did not end in 10 runs")
		}
		run, err := a.RunThread(ctx, id, types.RunAgentInput{ThreadID: id, RunID: fmt.Sprintf("r%d", n), Tools: tools, Messages: slices.Clone(messages)})
		if err != nil {
			t.Fatal(err)
		}
		var finished *events.RunFinishedEvent
		for e := range run {
			switch e := e.(type) {
			case *events.ToolCallStartEvent:
				fake.mu.Lock()
				made := fake.called[e.ToolCallID]
				fake.mu.Unlock()
				if !made {
					t.Errorf("run r%d: the page was shown app call %s before the agent made its MCP call", n, e.ToolCallID)
				}
				shown[e.ToolCallID] = true
			case *events.ToolCallResultEvent:
				answered[e.ToolCallID] = true
			case *events.RunFinishedEvent:
				finished = e
			}
		}
		if finished == nil {
			t.Fatalf("run r%d did not finish", n)
		}
		var pending []string
		if finished.Outcome != nil {
			pending = finished.Outcome.PendingToolCallIDs
		}
		// The page runs every call it was shown without a result, and answers it in the next run.
		var ran []string
		for call := range shown {
			if !answered[call] {
				ran = append(ran, call)
			}
		}
		slices.Sort(ran)
		for _, call := range ran {
			if !slices.Contains(pending, call) {
				t.Errorf("run r%d finished naming %v: the page runs %s too, and the bridge drops its answer", n, pending, call)
			}
		}
		if t.Failed() {
			return
		}
		if len(pending) == 0 {
			break // the turn ended
		}
		if len(ran) == 0 {
			t.Fatalf("run r%d names %v, all answered already: the turn hangs", n, pending)
		}
		for _, call := range ran {
			answered[call] = true
			messages = append(messages, types.Message{ID: "m-" + call, Role: types.RoleTool, ToolCallID: call, Content: "ok " + call})
		}
	}

	fake.mu.Lock()
	defer fake.mu.Unlock()
	for i := 1; i <= calls; i++ {
		call := fmt.Sprintf("call-%d", i)
		if fake.answers[call] != "ok "+call {
			t.Errorf("the agent got %q for %s, want %q", fake.answers[call], call, "ok "+call)
		}
	}
	if !fake.ended {
		t.Error("the turn's prompt did not return")
	}
}

// The first prompt calls a frontend tool. A second prompt needs no tools.
type interruptedAppAgent struct{ *parallelAgent }

func (f *interruptedAppAgent) Cancel(context.Context, acp.CancelNotification) error { return nil }
func (f *interruptedAppAgent) Prompt(ctx context.Context, req acp.PromptRequest) (acp.PromptResponse, error) {
	if req.Prompt[0].Text.Text == "next" {
		return acp.PromptResponse{StopReason: acp.StopReasonEndTurn}, nil
	}
	return f.parallelAgent.Prompt(ctx, req)
}

func TestNewMessageAfterLostAppResult(t *testing.T) {
	for _, receipt := range []bool{true, false} {
		t.Run(fmt.Sprintf("receipt-%t", receipt), func(t *testing.T) { newMessageAfterLostAppResult(t, receipt) })
	}
}
func newMessageAfterLostAppResult(t *testing.T, receipt bool) {
	fake := &interruptedAppAgent{&parallelAgent{calls: 1, called: map[string]bool{}, answers: map[string]string{}}}
	clientIn, agentOut := io.Pipe()
	agentIn, clientOut := io.Pipe()
	defer clientIn.Close()
	defer agentIn.Close()
	fake.conn = acp.NewAgentSideConnection(fake, agentOut, agentIn)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	a, err := agent.New(ctx, struct {
		io.Reader
		io.Writer
	}{clientIn, clientOut}, agent.Options{Cwd: "/", AppTools: &mcp.Implementation{Name: "web", Version: "test"}, InterruptibleAppTool: func(name string) bool { return name == "pick" }})
	if err != nil {
		t.Fatal(err)
	}
	tools := []types.Tool{{Name: "pick", Parameters: map[string]any{"type": "object"}}}
	id, err := a.NewThread(ctx, agent.Open{Tools: tools})
	if err != nil {
		t.Fatal(err)
	}
	in := types.RunAgentInput{ThreadID: id, RunID: "r1", Tools: tools, Messages: []types.Message{{ID: "u1", Role: types.RoleUser, Content: "pick"}}}
	first, err := a.RunThread(ctx, id, in)
	if err != nil {
		t.Fatal(err)
	}
	var callID string
	for e := range first {
		if e, ok := e.(*events.ToolCallStartEvent); ok && e.ToolCallName == "pick" {
			callID = e.ToolCallID
		}
	}
	if callID == "" {
		t.Fatal("page never received the call")
	}
	if _, err := a.Connect(ctx, id); err != agent.ErrNoRun {
		t.Fatalf("reconnecting would replay the page action: %v", err)
	}
	paused, err := a.Thread(ctx, id, agent.Open{})
	if err != nil || !paused.Running || paused.State.WaitingForAppTools[callID] != "pick" {
		t.Fatalf("restored thread missing the pending call: %+v, %v", paused, err)
	}
	in.RunID = "r2"
	in.Messages = append(in.Messages, types.Message{ID: "a", Role: types.RoleAssistant, ToolCalls: []types.ToolCall{{ID: callID, Type: "function", Function: types.FunctionCall{Name: "pick", Arguments: "{}"}}}}, types.Message{ID: "u2", Role: types.RoleUser, Content: "next"})
	if receipt {
		last := len(in.Messages) - 1
		in.Messages = slices.Insert(in.Messages, last, types.Message{ID: "receipt", Role: types.RoleTool, ToolCallID: callID, Content: "clicked once"})
	}
	next, err := a.RunThread(ctx, id, in)
	if err != nil {
		t.Fatal(err)
	}
	for range next {
	}
	th, err := a.Thread(ctx, id, agent.Open{})
	if receipt && !slices.ContainsFunc(th.Messages, func(m agui.Message) bool { return m["toolCallId"] == callID && m["content"] == "clicked once" }) {
		t.Fatalf("the real result was dropped from history: %v", th.Messages)
	}
	if err != nil || th.Running || th.Messages[len(th.Messages)-1]["content"] != "next" {
		t.Fatalf("next prompt did not complete: %+v, %v", th, err)
	}
}
