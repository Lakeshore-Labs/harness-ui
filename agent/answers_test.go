package agent

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"

	"github.com/Lakeshore-Labs/harness-ui/internal/agui"
)

// The client's answer to a turn being cancelled is in the history once, after the run that asked
// and before what the turn did next, also when the request that brought it left before the turn
// ended and when the turn ended with nothing more. A call the client was never shown ends with
// the turn.
func TestAnswerOfCancelledTurnInHistory(t *testing.T) {
	for _, more := range []bool{true, false} {
		name := "the turn ends with nothing more"
		if more {
			name = "the turn says more before it ends"
		}
		t.Run(name, func(t *testing.T) {
			s := &session{tr: agui.New("s"), asked: map[string]chan agui.Answer{}, prompting: true, turnEnded: make(chan struct{}), stateWake: make(chan struct{})}
			s.last = &run{id: "r1", wake: make(chan struct{})}
			out, _ := s.tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"})
			s.emit(out)
			call, out := s.tr.AppToolCall("pick", nil, "")
			s.emit(out) // the run finishes with the call pending
			asked := make(chan agui.Answer, 1)
			s.asked[call] = asked
			late, _ := s.tr.AppToolCall("pick", []byte(`{"n":2}`), "") // after the run: the client is not shown it
			unseen := make(chan agui.Answer, 1)
			s.asked[late] = unseen

			gone, cancel := context.WithCancel(t.Context())
			cancel() // the client leaves while the bridge waits for the turn to end
			in := types.RunAgentInput{ThreadID: "t", RunID: "r2", Messages: []types.Message{
				{ID: "answer", Role: types.RoleTool, ToolCallID: call, Content: "cancelled", Error: "cancelled"},
				{ID: "again", Role: types.RoleTool, ToolCallID: call, Content: "cancelled", Error: "cancelled"}, // a repeat is not a second answer
				{ID: "u2", Role: types.RoleUser, Content: "next"}}}
			if _, err := s.start(gone, in, acp.PromptRequest{Prompt: []acp.ContentBlock{acp.TextBlock("next")}}); !errors.Is(err, context.Canceled) {
				t.Fatalf("start: %v, want the request's cancellation", err)
			}
			if a := <-asked; a.Tool == nil || a.Tool.ID != "answer" {
				t.Fatalf("the call was answered %+v, want the client's answer", a)
			}
			if _, open := <-unseen; open {
				t.Error("the call the client was never shown was answered, want it withdrawn")
			}
			if more {
				s.update(acp.SessionNotification{Update: acp.SessionUpdate{AgentMessageChunk: &acp.SessionUpdateAgentMessageChunk{Content: acp.TextBlock("after")}}})
			}
			s.prompt(nil, acp.PromptRequest{}) // the turn ends

			at := func(want func(agui.Message) bool) int { return slices.IndexFunc(s.messages, want) }
			asking := at(func(m agui.Message) bool { return m["role"] == "assistant" && m["toolCalls"] != nil })
			answer := at(func(m agui.Message) bool { return m["id"] == "answer" })
			if asking < 0 || answer < asking {
				t.Fatalf("the call at %d and its answer at %d, want the call then the answer: %v", asking, answer, s.messages)
			}
			if after := at(func(m agui.Message) bool { return m["content"] == "after" }); more && after < answer {
				t.Errorf("the turn's later text at %d, want it after the answer at %d: %v", after, answer, s.messages)
			}
			if n := len(s.messages) - len(slices.DeleteFunc(slices.Clone(s.messages), func(m agui.Message) bool { return m["toolCallId"] == call })); n != 1 {
				t.Errorf("the history has %d tool messages for the call, want 1: %v", n, s.messages)
			}
		})
	}
}
