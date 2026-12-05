package agent_test

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"sync"
	"testing"

	acp "github.com/coder/acp-go-sdk"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// promptAgent is an ACP agent that keeps the system prompt each open of a session sent.
type promptAgent struct {
	acp.Agent // the rest: not called
	takes     bool
	mu        sync.Mutex
	sent      []string // each open's system prompt, as JSON
	cwds      []string // each open's working directory
}

func (f *promptAgent) Initialize(context.Context, acp.InitializeRequest) (acp.InitializeResponse, error) {
	caps := acp.SessionCapabilities{Close: &acp.SessionCloseCapabilities{}}
	if f.takes {
		caps.SystemPrompt = &acp.SessionSystemPromptCapabilities{}
	}
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber,
		AgentCapabilities: acp.AgentCapabilities{LoadSession: true, SessionCapabilities: caps}}, nil
}

func (f *promptAgent) keep(p *acp.SystemPrompt) {
	b, _ := json.Marshal(p)
	f.mu.Lock()
	f.sent = append(f.sent, string(b))
	f.mu.Unlock()
}

func (f *promptAgent) NewSession(_ context.Context, r acp.NewSessionRequest) (acp.NewSessionResponse, error) {
	f.keep(r.SystemPrompt)
	f.mu.Lock()
	f.cwds = append(f.cwds, r.Cwd)
	f.mu.Unlock()
	return acp.NewSessionResponse{SessionId: "s1"}, nil
}

func (f *promptAgent) LoadSession(_ context.Context, r acp.LoadSessionRequest) (acp.LoadSessionResponse, error) {
	f.keep(r.SystemPrompt)
	f.mu.Lock()
	f.cwds = append(f.cwds, r.Cwd)
	f.mu.Unlock()
	return acp.LoadSessionResponse{}, nil
}

func (f *promptAgent) CloseSession(context.Context, acp.CloseSessionRequest) (acp.CloseSessionResponse, error) {
	return acp.CloseSessionResponse{}, nil
}

func newPromptAgent(t *testing.T, takes bool, opts agent.Options) (*agent.Agent, *promptAgent) {
	fake := &promptAgent{takes: takes}
	clientIn, agentOut := io.Pipe()
	agentIn, clientOut := io.Pipe()
	acp.NewAgentSideConnection(fake, agentOut, agentIn)
	a, err := agent.New(context.Background(), struct {
		io.Reader
		io.Writer
	}{clientIn, clientOut}, opts)
	if err != nil {
		t.Fatal(err)
	}
	return a, fake
}

// The host's system prompt for a session (Session.SystemPrompt, from Open) goes in each open,
// new and reopened, with the page's instructions after it; Options.SystemPrompt yields to it.
func TestOpenSystemPrompt(t *testing.T) {
	host := &acp.SystemPrompt{Mode: acp.SystemPromptModeAppend, Content: []acp.ContentBlock{acp.TextBlock("assistant")}}
	open := func(context.Context, string) (agent.Session, error) { return agent.Session{SystemPrompt: host}, nil }
	a, fake := newPromptAgent(t, true, agent.Options{Cwd: "/", Open: open,
		SystemPrompt: &acp.SystemPrompt{Mode: acp.SystemPromptModeAppend, Content: []acp.ContentBlock{acp.TextBlock("agent-wide")}}})
	ctx := context.Background()
	id, err := a.NewThread(ctx, agent.Open{System: "page"})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Close(ctx, id); err != nil {
		t.Fatal(err)
	}
	if _, err := a.Thread(ctx, id, agent.Open{System: "page"}); err != nil {
		t.Fatal(err)
	}
	want := `{"content":[{"text":"assistant","type":"text"},{"text":"page","type":"text"}],"mode":"append"}`
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if len(fake.sent) != 2 || fake.sent[0] != want || fake.sent[1] != want {
		t.Errorf("opens sent %q, want the host's then the page's, on new and on load: %s", fake.sent, want)
	}
}

// An agent that takes no system prompt refuses a session the host gives one: the open fails.
func TestOpenSystemPromptRefused(t *testing.T) {
	open := func(context.Context, string) (agent.Session, error) {
		return agent.Session{SystemPrompt: &acp.SystemPrompt{Mode: acp.SystemPromptModeAppend, Content: []acp.ContentBlock{acp.TextBlock("x")}}}, nil
	}
	a, _ := newPromptAgent(t, false, agent.Options{Cwd: "/", Open: open})
	if _, err := a.NewThread(context.Background(), agent.Open{}); err == nil || !strings.Contains(err.Error(), "system prompt") {
		t.Errorf("open with a system prompt the agent doesn't take: %v, want refused", err)
	}
}

type homeKey struct{}

// CwdFor gives each request's sessions their own working directory (e.g. the caller's home), on
// new and on load; without one, Options.Cwd.
func TestCwdFor(t *testing.T) {
	cwdFor := func(ctx context.Context) string { h, _ := ctx.Value(homeKey{}).(string); return h }
	a, fake := newPromptAgent(t, true, agent.Options{Cwd: "/srv", CwdFor: cwdFor})
	alice := context.WithValue(context.Background(), homeKey{}, "/home/alice")
	id, err := a.NewThread(alice, agent.Open{})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Close(alice, id); err != nil {
		t.Fatal(err)
	}
	if _, err := a.Thread(alice, id, agent.Open{}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.NewThread(context.Background(), agent.Open{}); err != nil {
		t.Fatal(err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if got, want := strings.Join(fake.cwds, " "), "/home/alice /home/alice /srv"; got != want {
		t.Errorf("opens' cwd %q, want %q", got, want)
	}
}
