package agent_test

import (
	"context"
	"io"
	"testing"
	"time"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// waitingAgent is an ACP agent whose turn asks permission for a tool call and, once allowed, works
// until it is cancelled (session/cancel).
type waitingAgent struct {
	acp.Agent // the rest: not called
	conn      *acp.AgentSideConnection
	cancelled chan struct{}
}

func (f *waitingAgent) Initialize(context.Context, acp.InitializeRequest) (acp.InitializeResponse, error) {
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber}, nil
}

func (f *waitingAgent) NewSession(context.Context, acp.NewSessionRequest) (acp.NewSessionResponse, error) {
	return acp.NewSessionResponse{SessionId: "s1"}, nil
}

func (f *waitingAgent) Cancel(context.Context, acp.CancelNotification) error {
	close(f.cancelled)
	return nil
}

func (f *waitingAgent) Prompt(ctx context.Context, _ acp.PromptRequest) (acp.PromptResponse, error) {
	id := acp.ToolCallId("toolu_1")
	if err := f.conn.SessionUpdate(ctx, acp.SessionNotification{SessionId: "s1", Update: acp.SessionUpdate{ToolCall: &acp.SessionUpdateToolCall{
		ToolCallId: id, Title: "Write", Status: acp.ToolCallStatusPending}}}); err != nil {
		return acp.PromptResponse{}, err
	}
	if _, err := f.conn.RequestPermission(ctx, acp.RequestPermissionRequest{SessionId: "s1",
		ToolCall: acp.ToolCallUpdate{ToolCallId: id},
		Options:  []acp.PermissionOption{{OptionId: "allow-once", Name: "Yes", Kind: acp.PermissionOptionKindAllowOnce}}}); err != nil {
		return acp.PromptResponse{}, err
	}
	<-ctx.Done() // the SDK ends the prompt's context on session/cancel
	return acp.PromptResponse{StopReason: acp.StopReasonCancelled}, nil
}

// Stop reaches the agent in a run that resumed its turn too: a turn that stopped for an approval
// goes on in the run that answers it, and Abort there sends session/cancel as in the turn's first run.
func TestAbortAfterResume(t *testing.T) {
	fake := &waitingAgent{cancelled: make(chan struct{})}
	clientIn, agentOut := io.Pipe()
	agentIn, clientOut := io.Pipe()
	fake.conn = acp.NewAgentSideConnection(fake, agentOut, agentIn)
	a, err := agent.New(context.Background(), struct {
		io.Reader
		io.Writer
	}{clientIn, clientOut}, agent.Options{Cwd: "/"})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	id, err := a.NewThread(ctx, agent.Open{})
	if err != nil {
		t.Fatal(err)
	}
	messages := []types.Message{{ID: "u", Role: types.RoleUser, Content: "go"}}
	first, err := a.RunThread(ctx, id, types.RunAgentInput{ThreadID: id, RunID: "r1", Messages: messages})
	if err != nil {
		t.Fatal(err)
	}
	var interrupt string
	for e := range first {
		if f, ok := e.(*events.RunFinishedEvent); ok && f.Outcome != nil && len(f.Outcome.Interrupts) > 0 {
			interrupt = f.Outcome.Interrupts[0].ID
		}
	}
	if interrupt == "" {
		t.Fatal("the first run did not end on the approval")
	}
	second, err := a.RunThread(ctx, id, types.RunAgentInput{ThreadID: id, RunID: "r2", Messages: messages,
		Resume: []types.ResumeEntry{{InterruptID: interrupt, Status: types.ResumeStatusResolved, Payload: map[string]any{"approved": true, "optionId": "allow-once"}}}})
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := a.Abort(ctx, id, "r2"); !ok || err != nil {
		t.Fatalf("Abort: %v, %v", ok, err)
	}
	select {
	case <-fake.cancelled:
	case <-time.After(2 * time.Second):
		t.Fatal("the agent was never sent session/cancel: its turn goes on after Stop")
	}
	for range second { // the run ends (the Go SDK's agent side answers a cancelled prompt with an error of its own)
	}
}
