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
)

// approvingAgent is an ACP agent in a mode that asks before a tool call (claude-agent-acp's
// Manual): its turn reports a call of the app's "pick" tool (named as Claude names MCP tools),
// asks permission for it, and on "allow" makes its MCP call and keeps the app's answer; on "reject"
// it reports the call failed and makes none.
type approvingAgent struct {
	acp.Agent // the rest: not called
	conn      *acp.AgentSideConnection
	mu        sync.Mutex
	server    acp.McpServerAcpId
	called    bool   // the MCP request was sent
	answer    string // the app's answer
	ended     bool   // the turn's prompt returned
}

func (f *approvingAgent) Initialize(context.Context, acp.InitializeRequest) (acp.InitializeResponse, error) {
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber,
		AgentCapabilities: acp.AgentCapabilities{McpCapabilities: acp.McpCapabilities{Acp: true}}}, nil
}

func (f *approvingAgent) NewSession(_ context.Context, r acp.NewSessionRequest) (acp.NewSessionResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range r.McpServers {
		if s.Acp != nil && s.Acp.Name == "web" {
			f.server = s.Acp.ServerId
		}
	}
	return acp.NewSessionResponse{SessionId: "s1"}, nil
}

func (f *approvingAgent) Prompt(ctx context.Context, _ acp.PromptRequest) (acp.PromptResponse, error) {
	defer func() { f.mu.Lock(); f.ended = true; f.mu.Unlock() }()
	f.mu.Lock()
	server := f.server
	f.mu.Unlock()
	if _, err := f.conn.UnstableMessageMcp(ctx, acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "init", Method: "initialize",
		Params: map[string]json.RawMessage{"protocolVersion": json.RawMessage(`"2025-06-18"`), "clientInfo": json.RawMessage(`{"name":"agent","version":"0"}`), "capabilities": json.RawMessage(`{}`)}}); err != nil {
		return acp.PromptResponse{}, err
	}
	name, id := "mcp__web__pick", acp.ToolCallId("toolu_1")
	if err := f.conn.SessionUpdate(ctx, acp.SessionNotification{SessionId: "s1", Update: acp.SessionUpdate{ToolCall: &acp.SessionUpdateToolCall{
		ToolCallId: id, Name: &name, Title: name, Status: acp.ToolCallStatusPending, RawInput: json.RawMessage(`{"n":1}`)}}}); err != nil {
		return acp.PromptResponse{}, err
	}
	title := "web: pick"
	res, err := f.conn.RequestPermission(ctx, acp.RequestPermissionRequest{SessionId: "s1",
		ToolCall: acp.ToolCallUpdate{ToolCallId: id, Title: acp.PatchSet(title)},
		Options: []acp.PermissionOption{
			{OptionId: "allow-once", Name: "Yes", Kind: acp.PermissionOptionKindAllowOnce},
			{OptionId: "reject", Name: "No", Kind: acp.PermissionOptionKindRejectOnce},
		}})
	if err != nil {
		return acp.PromptResponse{}, err
	}
	if res.Outcome.Selected == nil || res.Outcome.Selected.OptionId != "allow-once" {
		failed := acp.ToolCallStatusFailed
		err := f.conn.SessionUpdate(ctx, acp.SessionNotification{SessionId: "s1", Update: acp.SessionUpdate{ToolCallUpdate: &acp.SessionToolCallUpdate{
			ToolCallId: id, Status: acp.PatchSet(failed), RawOutput: acp.PatchSet(json.RawMessage(`"The user doesn't want to proceed"`))}}})
		return acp.PromptResponse{StopReason: acp.StopReasonEndTurn}, err
	}
	f.mu.Lock()
	f.called = true // before the request goes: the page may see the call as soon as it does
	f.mu.Unlock()
	mres, err := f.conn.UnstableMessageMcp(ctx, acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "call", Method: "tools/call",
		Params: map[string]json.RawMessage{"name": json.RawMessage(`"pick"`), "arguments": json.RawMessage(`{"n":1}`)}})
	if err != nil {
		return acp.PromptResponse{}, err
	}
	var out mcp.CallToolResult
	if mres.Result != nil && json.Unmarshal(mres.Result.Result, &out) == nil && len(out.Content) > 0 {
		f.mu.Lock()
		f.answer = out.Content[0].(*mcp.TextContent).Text
		f.mu.Unlock()
	}
	completed := acp.ToolCallStatusCompleted
	err = f.conn.SessionUpdate(ctx, acp.SessionNotification{SessionId: "s1", Update: acp.SessionUpdate{ToolCallUpdate: &acp.SessionToolCallUpdate{
		ToolCallId: id, Status: acp.PatchSet(completed)}}})
	return acp.PromptResponse{StopReason: acp.StopReasonEndTurn}, err
}

// An approval for an app call: the page can show it and answer it, and after "allow" it runs the
// call once and the turn ends; after "reject" it never runs the call and the turn ends. The page
// follows react-ag-ui's rules (@assistant-ui/react-ag-ui 0.1.11):
//   - an interrupt that names a tool call (toolCallId) withholds that call from the page for good,
//     whatever the interrupt and after it is answered (AgUiThreadController isToolCallNamedByInterrupt);
//   - a tool_call interrupt naming a call is an approval on that call's part, which needs the part
//     to be shown; a batch with a gate naming a call never shown projects no approval (tool-approval.ts
//     projectAgUiToolApprovals), and the UI has nowhere to show it;
//   - a tool_call interrupt naming no call is the app's own (useInterrupts): the UI shows it alone;
//   - the page runs every call it was shown without a result, unless withheld.
func TestAppToolCallApproval(t *testing.T) {
	t.Run("allow", func(t *testing.T) { approvedCall(t, true) })
	t.Run("reject", func(t *testing.T) { approvedCall(t, false) })
}

func approvedCall(t *testing.T, allow bool) {
	fake := &approvingAgent{}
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
	var resume []types.ResumeEntry
	shown := map[string]bool{}    // tool calls the page was shown, by id
	answered := map[string]bool{} // and those it has a result for (its own, or the agent's)
	withheld := map[string]bool{} // and those an interrupt named: never run
	ran := map[string]int{}       // the calls the page ran, and how often
	approvals := 0
	for n := 1; ; n++ {
		if n > 10 {
			t.Fatal("the turn did not end in 10 runs")
		}
		run, err := a.RunThread(ctx, id, types.RunAgentInput{ThreadID: id, RunID: fmt.Sprintf("r%d", n), Tools: tools,
			Messages: slices.Clone(messages), Resume: resume})
		if err != nil {
			t.Fatal(err)
		}
		resume = nil
		var finished *events.RunFinishedEvent
		for e := range run {
			switch e := e.(type) {
			case *events.ToolCallStartEvent:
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
		var interrupts []types.Interrupt
		if finished.Outcome != nil {
			pending, interrupts = finished.Outcome.PendingToolCallIDs, finished.Outcome.Interrupts
		}
		for _, i := range interrupts {
			if i.ToolCallID != "" {
				withheld[i.ToolCallID] = true
			}
		}
		// The page runs every call it was shown without a result, unless an interrupt named it.
		var runs []string
		for call := range shown {
			if !answered[call] && !withheld[call] {
				runs = append(runs, call)
			}
		}
		slices.Sort(runs)
		fake.mu.Lock()
		made := fake.called
		fake.mu.Unlock()
		for _, call := range runs {
			if !made {
				t.Errorf("run r%d: the page runs app call %s, which the agent has not made", n, call)
			}
			if !slices.Contains(pending, call) {
				t.Errorf("run r%d finished naming %v: the page runs %s too, and the bridge drops its answer", n, pending, call)
			}
		}
		if t.Failed() {
			return
		}
		if len(interrupts) > 0 {
			if len(interrupts) != 1 || interrupts[0].Reason != "tool_call" {
				t.Fatalf("run r%d: interrupts %+v, want one approval", n, interrupts)
			}
			i := interrupts[0]
			if i.ToolCallID != "" && !shown[i.ToolCallID] {
				t.Fatalf("run r%d: the approval names tool call %s, never shown: no card renders and the turn hangs", n, i.ToolCallID)
			}
			approvals++
			option := "reject"
			if allow {
				option = "allow-once"
			}
			resume = []types.ResumeEntry{{InterruptID: i.ID, Status: types.ResumeStatusResolved,
				Payload: map[string]any{"approved": allow, "optionId": option}}}
		}
		if len(pending) == 0 && len(interrupts) == 0 {
			break // the turn ended
		}
		if len(runs) == 0 && len(interrupts) == 0 {
			t.Fatalf("run r%d names %v, none the page runs: the turn hangs", n, pending)
		}
		for _, call := range runs {
			ran[call]++
			answered[call] = true
			messages = append(messages, types.Message{ID: "m-" + call, Role: types.RoleTool, ToolCallID: call, Content: "ok " + call})
		}
	}

	fake.mu.Lock()
	defer fake.mu.Unlock()
	if approvals != 1 {
		t.Errorf("%d approvals, want 1", approvals)
	}
	if allow {
		if ran["toolu_1"] != 1 || len(ran) != 1 {
			t.Errorf("the page ran %v, want toolu_1 once", ran)
		}
		if fake.answer != "ok toolu_1" {
			t.Errorf("the agent got %q, want %q", fake.answer, "ok toolu_1")
		}
	} else {
		if len(ran) != 0 || fake.called {
			t.Errorf("rejected, yet the page ran %v (the agent made its call: %v)", ran, fake.called)
		}
		if !answered["toolu_1"] {
			t.Error("the rejected call was never shown with its result")
		}
	}
	if !fake.ended {
		t.Error("the turn's prompt did not return")
	}
}
