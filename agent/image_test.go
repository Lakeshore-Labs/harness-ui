package agent_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"testing"
	"time"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// A page tool that answers with an image (browser_take_screenshot) reaches the agent as MCP image
// content: react-ag-ui sends a result of AG-UI content parts as the tool message's content.
func TestAppToolImageResult(t *testing.T) {
	fake := &parallelAgent{calls: 1, called: map[string]bool{}, answers: map[string]string{}, results: map[string]*mcp.CallToolResult{}}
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
	run := func(runID string, messages []types.Message) []string {
		r, err := a.RunThread(ctx, id, types.RunAgentInput{ThreadID: id, RunID: runID, Tools: tools, Messages: messages})
		if err != nil {
			t.Fatal(err)
		}
		var pending []string
		for e := range r {
			if f, ok := e.(*events.RunFinishedEvent); ok && f.Outcome != nil {
				pending = f.Outcome.PendingToolCallIDs
			}
		}
		return pending
	}
	user := types.Message{ID: "u", Role: types.RoleUser, Content: "go"}
	if p := run("r1", []types.Message{user}); len(p) != 1 || p[0] != "call-1" {
		t.Fatalf("pending %v, want [call-1]", p)
	}
	// The tool message as it comes over the wire (decoded into any).
	var answer types.Message
	if err := json.Unmarshal([]byte(`{"id":"m","role":"tool","toolCallId":"call-1","content":[
		{"type":"text","text":"shot"},
		{"type":"image","source":{"type":"data","value":"iVBORw0K","mimeType":"image/png"}}]}`), &answer); err != nil {
		t.Fatal(err)
	}
	run("r2", []types.Message{user, answer})

	fake.mu.Lock()
	defer fake.mu.Unlock()
	res := fake.results["call-1"]
	if res == nil || len(res.Content) != 2 {
		t.Fatalf("the agent got %+v, want text and an image", res)
	}
	if text, ok := res.Content[0].(*mcp.TextContent); !ok || text.Text != "shot" {
		t.Errorf("first block %#v, want text %q", res.Content[0], "shot")
	}
	img, ok := res.Content[1].(*mcp.ImageContent)
	if !ok || img.MIMEType != "image/png" || !bytes.Equal(img.Data, []byte("\x89PNG\r\n")) {
		t.Errorf("second block %#v, want the PNG image", res.Content[1])
	}
}
