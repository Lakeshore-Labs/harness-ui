package agent_test

import (
	"context"
	"errors"
	"io"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/internal/agui"
)

// continuedAgent's first turn calls the app's "pick" tool once; a turn prompted "next" calls nothing.
type continuedAgent struct {
	*parallelAgent
	cancels   atomic.Int32
	cancelled chan struct{} // gets one value per session/cancel
	next      atomic.Bool   // the "next" prompt came
}

func (f *continuedAgent) Cancel(context.Context, acp.CancelNotification) error {
	f.cancels.Add(1)
	f.cancelled <- struct{}{}
	return nil
}

func (f *continuedAgent) Prompt(ctx context.Context, req acp.PromptRequest) (acp.PromptResponse, error) {
	if req.Prompt[0].Text.Text == "next" {
		f.next.Store(true)
		return acp.PromptResponse{StopReason: acp.StopReasonEndTurn}, nil
	}
	return f.parallelAgent.Prompt(ctx, req)
}

// pendingCall runs a turn up to its call of the app's tool: the agent, the bridge, the run's
// input and the pending call's id.
func pendingCall(ctx context.Context, t *testing.T) (*continuedAgent, *agent.Agent, types.RunAgentInput, string) {
	t.Helper()
	fake := &continuedAgent{cancelled: make(chan struct{}, 2), parallelAgent: &parallelAgent{calls: 1, called: map[string]bool{}, answers: map[string]string{}}}
	clientIn, agentOut := io.Pipe()
	agentIn, clientOut := io.Pipe()
	t.Cleanup(func() { clientIn.Close(); agentIn.Close() })
	fake.conn = acp.NewAgentSideConnection(fake, agentOut, agentIn)
	a, err := agent.New(ctx, struct {
		io.Reader
		io.Writer
	}{clientIn, clientOut}, agent.Options{Cwd: "/", AppTools: &mcp.Implementation{Name: "web", Version: "test"}})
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
	var call string
	for e := range first {
		if f, ok := e.(*events.RunFinishedEvent); ok && f.Outcome != nil && len(f.Outcome.PendingToolCallIDs) == 1 {
			call = f.Outcome.PendingToolCallIDs[0]
		}
	}
	if call == "" {
		t.Fatal("the run did not finish with the call pending")
	}
	return fake, a, in, call
}

// A thread continues once the next run's messages answer every pending frontend call, "a failure
// is still an answer" (AG-UI 1.0, Frontend tools). react-ag-ui continues that way when the user
// sends a message while a call is pending: it answers the call with an error and sends both in one
// run (AgUiThreadController.ts append, cancelUnresolvedToolCalls). The waiting turn is cancelled
// and the message is the next turn's prompt, as Zed starts a turn (acp_thread.rs run_turn:
// request_cancellation, then the prompt); the history keeps the answer.
func TestMessageWithAnswersContinuesThread(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	fake, a, in, call := pendingCall(ctx, t)
	id := in.ThreadID

	asked := types.Message{ID: "a1", Role: types.RoleAssistant, ToolCalls: []types.ToolCall{{ID: call, Type: "function", Function: types.FunctionCall{Name: "pick", Arguments: `{"n":1}`}}}}
	next := types.Message{ID: "u2", Role: types.RoleUser, Content: "next"}
	in.RunID = "r2"
	in.Messages = []types.Message{in.Messages[0], asked, next}
	if _, err := a.RunThread(ctx, id, in); !errors.Is(err, agent.ErrTurn) {
		t.Fatalf("a message that leaves the call unanswered: %v, want ErrTurn", err)
	}

	const cancelled = "Tool call cancelled by user" // react-ag-ui's answer, as its error and content
	answer := types.Message{ID: call + ":tool", Role: types.RoleTool, ToolCallID: call, Content: `{"error":"` + cancelled + `"}`, Error: cancelled}
	in.Messages = []types.Message{in.Messages[0], asked, answer, next}
	second, err := a.RunThread(ctx, id, in)
	if err != nil {
		t.Fatalf("a message with the call's answer: %v", err)
	}
	for range second {
	}
	if fake.cancels.Load() != 1 {
		t.Errorf("the waiting turn got %d session/cancel, want 1", fake.cancels.Load())
	}
	if !fake.next.Load() {
		t.Error("the message was not prompted")
	}
	th, err := a.Thread(ctx, id, agent.Open{})
	if err != nil {
		t.Fatal(err)
	}
	if th.Running {
		t.Error("the thread is still running")
	}
	at := func(want func(agui.Message) bool) int { return slices.IndexFunc(th.Messages, want) }
	result := at(func(m agui.Message) bool { return m["role"] == "tool" && m["toolCallId"] == call })
	message := at(func(m agui.Message) bool { return m["id"] == "u2" })
	if result < 0 || message < result {
		t.Errorf("the history has the answer at %d and the message at %d, want the answer then the message: %v", result, message, th.Messages)
	}
}

// The waiting turn is cancelled also when the client that sent the message has already left.
func TestClientLeavesWhileTurnIsCancelled(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	fake, a, in, call := pendingCall(ctx, t)
	in.RunID = "r2"
	in.Messages = append(in.Messages,
		types.Message{ID: "a1", Role: types.RoleAssistant, ToolCalls: []types.ToolCall{{ID: call, Type: "function", Function: types.FunctionCall{Name: "pick", Arguments: `{"n":1}`}}}},
		types.Message{ID: call + ":tool", Role: types.RoleTool, ToolCallID: call, Content: "cancelled", Error: "cancelled"},
		types.Message{ID: "u2", Role: types.RoleUser, Content: "next"})
	gone, leave := context.WithCancel(ctx)
	leave()
	a.RunThread(gone, in.ThreadID, in) // its outcome depends on whether the turn ends before the bridge sees the client gone
	select {
	case <-fake.cancelled:
	case <-ctx.Done():
		t.Fatal("the waiting turn got no session/cancel")
	}
}

// A page that opens a thread whose turn waits on frontend calls is given no run to rejoin: a
// rejoined run would show it the calls again, and react-ag-ui runs every frontend call it is shown
// without a result, though the page before it may have run them. It gets the history with the
// calls unanswered, as CopilotKit restores a thread without running its tools; the user's next
// message answers them and continues the thread.
func TestThreadWaitingOnFrontendCallsHasNoRunToRejoin(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	_, a, in, call := pendingCall(ctx, t)
	th, err := a.Thread(ctx, in.ThreadID, agent.Open{})
	if err != nil {
		t.Fatal(err)
	}
	if th.Running || th.RunID != nil {
		t.Errorf("the thread reports running=%t and run %v, want no run to rejoin", th.Running, th.RunID)
	}
	asked := slices.ContainsFunc(th.Messages, func(m agui.Message) bool {
		calls, _ := m["toolCalls"].([]any)
		return m["role"] == "assistant" && slices.ContainsFunc(calls, func(c any) bool { return c.(map[string]any)["id"] == call })
	})
	answered := slices.ContainsFunc(th.Messages, func(m agui.Message) bool { return m["role"] == "tool" && m["toolCallId"] == call })
	if !asked || answered {
		t.Errorf("the history has the call: %t, and an answer to it: %t, want the call unanswered: %v", asked, answered, th.Messages)
	}
}
