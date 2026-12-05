package agent_test

import (
	"context"
	"errors"
	"io"
	"testing"

	acp "github.com/coder/acp-go-sdk"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// optionsAgent is an ACP agent with a mode option: it answers session/options (when it advertises
// sessionCapabilities.options) and keeps the initial values session/new brings.
type optionsAgent struct {
	acp.Agent // the rest: not called
	offers    bool
	initial   []acp.InitialSessionConfigOption
}

var modes = []acp.SessionConfigOption{{Select: &acp.SessionConfigOptionSelect{Id: "mode", Name: "Mode", Type: "select", CurrentValue: "auto",
	Options: acp.SessionConfigSelectOptions{Ungrouped: &acp.SessionConfigSelectOptionsUngrouped{{Value: "auto", Name: "Auto"}, {Value: "default", Name: "Manual"}}}}}}

func (f *optionsAgent) Initialize(context.Context, acp.InitializeRequest) (acp.InitializeResponse, error) {
	var caps acp.SessionCapabilities
	if f.offers {
		caps.Options = &acp.SessionOptionsCapabilities{}
	}
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber, AgentCapabilities: acp.AgentCapabilities{SessionCapabilities: caps}}, nil
}

func (f *optionsAgent) UnstableSessionOptions(context.Context, acp.UnstableSessionOptionsRequest) (acp.UnstableSessionOptionsResponse, error) {
	return acp.UnstableSessionOptionsResponse{ConfigOptions: modes}, nil
}

func (f *optionsAgent) NewSession(_ context.Context, r acp.NewSessionRequest) (acp.NewSessionResponse, error) {
	f.initial = r.ConfigOptions
	return acp.NewSessionResponse{SessionId: "s1", ConfigOptions: modes}, nil
}

func newOptionsAgent(t *testing.T, offers bool) (*agent.Agent, *optionsAgent) {
	t.Helper()
	fake := &optionsAgent{offers: offers}
	clientIn, agentOut := io.Pipe()
	agentIn, clientOut := io.Pipe()
	acp.NewAgentSideConnection(fake, agentOut, agentIn)
	a, err := agent.New(context.Background(), struct {
		io.Reader
		io.Writer
	}{clientIn, clientOut}, agent.Options{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	return a, fake
}

// A new thread's options come from session/options, and the session starts with the values the
// page set (session/new configOptions, as ACP's initial values).
func TestNewThreadOptions(t *testing.T) {
	a, fake := newOptionsAgent(t, true)
	options, err := a.Options(context.Background())
	if err != nil || len(options) != 1 || options[0].Select.CurrentValue != "auto" {
		t.Fatalf("options %+v, %v", options, err)
	}
	options[0].Select.CurrentValue = "default" // the page's pick
	if _, err := a.NewThread(context.Background(), agent.Open{ConfigOptions: options}); err != nil {
		t.Fatal(err)
	}
	if len(fake.initial) != 1 || fake.initial[0].ValueId == nil || fake.initial[0].ValueId.ConfigId != "mode" || fake.initial[0].ValueId.Value != "default" {
		t.Errorf("session/new configOptions %+v, want mode=default", fake.initial)
	}
}

// An agent without session/options: no options to show (ErrUnsupported), and session/new gets no
// initial values (ACP: clients MUST only send them when the agent advertises the capability).
func TestNewThreadOptionsUnsupported(t *testing.T) {
	a, fake := newOptionsAgent(t, false)
	if _, err := a.Options(context.Background()); !errors.Is(err, agent.ErrUnsupported) {
		t.Errorf("Options: %v, want ErrUnsupported", err)
	}
	if _, err := a.NewThread(context.Background(), agent.Open{ConfigOptions: modes}); err != nil {
		t.Fatal(err)
	}
	if fake.initial != nil {
		t.Errorf("session/new configOptions %+v, want none", fake.initial)
	}
}
