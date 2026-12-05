package agent_test

import (
	"context"
	"encoding/json"
	"io"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// modeAgent is an ACP agent with a permission mode option, in the mode that asks: its turn
// reports a call and asks permission for it. It keeps the order of what the client sent it.
type modeAgent struct {
	acp.Agent // the rest: not called
	conn      *acp.AgentSideConnection
	mu        sync.Mutex
	mode      acp.SessionConfigValueId
	got       []string // "set <mode>", "answer <option>", in the order they came
}

func (f *modeAgent) options() []acp.SessionConfigOption {
	return []acp.SessionConfigOption{{Select: &acp.SessionConfigOptionSelect{Id: "mode", Name: "Mode", Type: "select", CurrentValue: f.mode,
		Options: acp.SessionConfigSelectOptions{Ungrouped: &acp.SessionConfigSelectOptionsUngrouped{{Value: "default", Name: "Manual"}, {Value: "bypassPermissions", Name: "Bypass permissions"}}}}}}
}

func (f *modeAgent) Initialize(context.Context, acp.InitializeRequest) (acp.InitializeResponse, error) {
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber}, nil
}

func (f *modeAgent) NewSession(context.Context, acp.NewSessionRequest) (acp.NewSessionResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return acp.NewSessionResponse{SessionId: "s1", ConfigOptions: f.options()}, nil
}

func (f *modeAgent) SetSessionConfigOption(_ context.Context, r acp.SetSessionConfigOptionRequest) (acp.SetSessionConfigOptionResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.mode = r.ValueId.Value
	f.got = append(f.got, "set "+string(f.mode))
	return acp.SetSessionConfigOptionResponse{ConfigOptions: f.options()}, nil
}

func (f *modeAgent) Prompt(ctx context.Context, _ acp.PromptRequest) (acp.PromptResponse, error) {
	id := acp.ToolCallId("toolu_1")
	if err := f.conn.SessionUpdate(ctx, acp.SessionNotification{SessionId: "s1", Update: acp.SessionUpdate{ToolCall: &acp.SessionUpdateToolCall{
		ToolCallId: id, Title: "Write", Status: acp.ToolCallStatusPending}}}); err != nil {
		return acp.PromptResponse{}, err
	}
	res, err := f.conn.RequestPermission(ctx, acp.RequestPermissionRequest{SessionId: "s1", ToolCall: acp.ToolCallUpdate{ToolCallId: id},
		Options: []acp.PermissionOption{{OptionId: "allow-once", Name: "Yes", Kind: acp.PermissionOptionKindAllowOnce}}})
	if err != nil {
		return acp.PromptResponse{}, err
	}
	f.mu.Lock()
	if res.Outcome.Selected != nil {
		f.got = append(f.got, "answer "+string(res.Outcome.Selected.OptionId))
	}
	f.mu.Unlock()
	return acp.PromptResponse{StopReason: acp.StopReasonEndTurn}, nil
}

// A config option the user changes while a turn waits on them (an approval is open) goes to the
// agent with the run that answers it, before the answer: ACP lets a client set an option "at any
// point during a session, whether the Agent is idle or generating a response" (Session Config
// Options, "Setting a config option"). Dropped, the page's picker falls back to the agent's value
// and the turn's next calls ask again.
func TestConfigChangeWhileTurnWaits(t *testing.T) {
	fake := &modeAgent{mode: "default"}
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
	// drain reads a run to its end: the config options it showed last, and its interrupts.
	drain := func(in types.RunAgentInput) (shown string, interrupts []types.Interrupt) {
		t.Helper()
		run, err := a.RunThread(ctx, id, in)
		if err != nil {
			t.Fatal(err)
		}
		for e := range run {
			switch e := e.(type) {
			case *events.StateSnapshotEvent, *events.StateDeltaEvent:
				if b, _ := json.Marshal(e); strings.Contains(string(b), "configOptions") {
					shown = string(b)
				}
			case *events.RunFinishedEvent:
				if e.Outcome != nil {
					interrupts = e.Outcome.Interrupts
				}
			}
		}
		return shown, interrupts
	}
	messages := []types.Message{{ID: "u", Role: types.RoleUser, Content: "go"}}
	_, interrupts := drain(types.RunAgentInput{ThreadID: id, RunID: "r1", Messages: messages})
	if len(interrupts) != 1 {
		t.Fatalf("interrupts %+v, want the approval", interrupts)
	}

	// The user picks Bypass permissions while the approval is open, then answers it.
	picked := map[string]any{"configOptions": []any{map[string]any{"id": "mode", "name": "Mode", "type": "select", "currentValue": "bypassPermissions"}}}
	shown, _ := drain(types.RunAgentInput{ThreadID: id, RunID: "r2", Messages: messages, State: picked,
		Resume: []types.ResumeEntry{{InterruptID: interrupts[0].ID, Status: types.ResumeStatusResolved, Payload: map[string]any{"approved": true, "optionId": "allow-once"}}}})

	fake.mu.Lock()
	defer fake.mu.Unlock()
	if want := []string{"set bypassPermissions", "answer allow-once"}; !slices.Equal(fake.got, want) {
		t.Errorf("the agent got %v, want %v", fake.got, want)
	}
	if !strings.Contains(shown, `"currentValue":"bypassPermissions"`) {
		t.Errorf("the run last showed the options as %s, want the mode the user picked", shown)
	}
}
