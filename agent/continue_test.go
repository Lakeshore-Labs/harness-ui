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
	cancels atomic.Int32
	next    atomic.Bool // the "next" prompt came
}

func (f *continuedAgent) Cancel(context.Context, acp.CancelNotification) error {
	f.cancels.Add(1)
	return nil
}

func (f *continuedAgent) Prompt(ctx context.Context, req acp.PromptRequest) (acp.PromptResponse, error) {
	if req.Prompt[0].Text.Text == "next" {
		f.next.Store(true)
		return acp.PromptResponse{StopReason: acp.StopReasonEndTurn}, nil
	}
	return f.parallelAgent.Prompt(ctx, req)
}

// A thread continues once the next run's messages answer every pending frontend call, "a failure
// is still an answer" (AG-UI 1.0, Frontend tools). react-ag-ui continues that way when the user
// sends a message while a call is pending: it answers the call with an error and sends both in one
// run (AgUiThreadController.ts append, cancelUnresolvedToolCalls). The waiting turn is cancelled
// and the message is the next turn's prompt, as Zed starts a turn (acp_thread.rs run_turn:
// request_cancellation, then the prompt); the history keeps the answer.
func TestMessageWithAnswersContinuesThread(t *testing.T) {
	fake := &continuedAgent{parallelAgent: &parallelAgent{calls: 1, called: map[string]bool{}, answers: map[string]string{}}}
	clientIn, agentOut := io.Pipe()
	agentIn, clientOut := io.Pipe()
	defer clientIn.Close()
	defer agentIn.Close()
	fake.conn = acp.NewAgentSideConnection(fake, agentOut, agentIn)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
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
