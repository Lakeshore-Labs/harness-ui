package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Lakeshore-Labs/acp-memory/memorytest"
	"github.com/Lakeshore-Labs/acp-memory/sqlite"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// recallingAgent is an ACP agent that reaches MCP servers over ACP. Told something, it answers OK.
// Asked a question, it searches the earlier sessions with the memory server's sessions_search, as
// a model would, and answers with what the search returned.
type recallingAgent struct {
	acp.Agent // the rest: not called
	conn      *acp.AgentSideConnection
	mu        sync.Mutex
	sessions  int
	memory    map[acp.SessionId]acp.McpServerAcpId
}

func (f *recallingAgent) Initialize(context.Context, acp.InitializeRequest) (acp.InitializeResponse, error) {
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber, AgentCapabilities: acp.AgentCapabilities{McpCapabilities: acp.McpCapabilities{Acp: true}}}, nil
}

func (f *recallingAgent) NewSession(_ context.Context, r acp.NewSessionRequest) (acp.NewSessionResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sessions++
	id := acp.SessionId(fmt.Sprintf("s%d", f.sessions))
	for _, s := range r.McpServers {
		if s.Acp != nil && s.Acp.Name == "memory" {
			f.memory[id] = s.Acp.ServerId
		}
	}
	return acp.NewSessionResponse{SessionId: id}, nil
}

func (f *recallingAgent) Prompt(ctx context.Context, r acp.PromptRequest) (acp.PromptResponse, error) {
	answer := "OK"
	if strings.HasPrefix(r.Prompt[0].Text.Text, "What") {
		f.mu.Lock()
		server := f.memory[r.SessionId]
		f.mu.Unlock()
		// MCP over ACP (mcp/message): initialize the server, then call its tool.
		if _, err := f.conn.UnstableMessageMcp(ctx, acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "1", Method: "initialize",
			Params: map[string]json.RawMessage{"protocolVersion": json.RawMessage(`"2025-06-18"`), "clientInfo": json.RawMessage(`{"name":"agent","version":"0"}`), "capabilities": json.RawMessage(`{}`)}}); err != nil {
			return acp.PromptResponse{}, err
		}
		found, err := f.conn.UnstableMessageMcp(ctx, acp.UnstableMessageMcpRequest{ServerId: server, RequestId: "2", Method: "tools/call",
			Params: map[string]json.RawMessage{"name": json.RawMessage(`"sessions_search"`), "arguments": json.RawMessage(`{"query":"Crosswind handoff code"}`)}})
		if err != nil {
			return acp.PromptResponse{}, err
		}
		result, _ := json.Marshal(found.Result)
		answer = string(result)
	}
	if err := f.conn.SessionUpdate(ctx, acp.SessionNotification{SessionId: r.SessionId, Update: acp.UpdateAgentMessageText(answer)}); err != nil {
		return acp.PromptResponse{}, err
	}
	return acp.PromptResponse{StopReason: acp.StopReasonEndTurn}, nil
}

// A thread is told a code. A new thread, asked for it, finds it with the memory tools the host
// served its session, in what the host recorded from the first: through the bridge, unchanged.
func TestAThreadRecallsWhatAnotherWasTold(t *testing.T) {
	ctx := context.Background()
	journal, err := sqlite.Open(filepath.Join(t.TempDir(), "journal.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer journal.Close()
	fake := &recallingAgent{memory: map[acp.SessionId]acp.McpServerAcpId{}}
	clientIn, agentOut := io.Pipe()
	agentIn, clientOut := io.Pipe()
	fake.conn = acp.NewAgentSideConnection(fake, agentOut, agentIn)
	const dir = "/work/orchard"
	a, flush, err := remember(ctx, journal, dir, struct {
		io.Reader
		io.Writer
	}{clientIn, clientOut}, agent.Options{})
	if err != nil {
		t.Fatal(err)
	}

	say := func(text string) string {
		id, err := a.NewThread(ctx, agent.Open{})
		if err != nil {
			t.Fatal(err)
		}
		run, err := a.RunThread(ctx, id, types.RunAgentInput{ThreadID: id, RunID: "r1", Messages: []types.Message{{ID: "u", Role: types.RoleUser, Content: text}}})
		if err != nil {
			t.Fatal(err)
		}
		var events strings.Builder
		for e := range run {
			b, _ := json.Marshal(e)
			events.Write(b)
		}
		return events.String()
	}

	say("The Crosswind project handoff code is WB-7f3a91c2. Reply with only OK.")
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) { // the journal is written beside the stream
		if len(memorytest.Recorded(t, journal, dir)) >= 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the first thread was not recorded")
		}
	}
	if answer := say("What is the Crosswind project handoff code?"); !strings.Contains(answer, "WB-7f3a91c2") {
		t.Fatalf("the second thread did not recall the code: %s", answer)
	}

	clientOut.Close()
	if err := flush(); err != nil {
		t.Fatal(err)
	}
	entries := memorytest.Recorded(t, journal, dir)
	var recorded []string
	for _, e := range entries {
		recorded = append(recorded, e.Session+" "+e.Role)
	}
	if got, want := strings.Join(recorded, ", "), "s1 user, s1 assistant, s2 user, s2 assistant"; got != want {
		t.Fatalf("recorded %s, want %s", got, want)
	}
}
