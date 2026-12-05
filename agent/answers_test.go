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
// ended.
func TestAnswerOfCancelledTurnInHistory(t *testing.T) {
	s := &session{tr: agui.New("s"), asked: map[string]chan agui.Answer{}, prompting: true, turnEnded: make(chan struct{})}
	s.last = &run{id: "r1", wake: make(chan struct{})}
	out, _ := s.tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"})
	s.emit(out)
	call, out := s.tr.AppToolCall("pick", nil, "")
	s.emit(out) // the run finishes with the call pending
	asked := make(chan agui.Answer, 1)
	s.asked[call] = asked

	gone, cancel := context.WithCancel(t.Context())
	cancel() // the client leaves while the bridge waits for the turn to end
	in := types.RunAgentInput{ThreadID: "t", RunID: "r2", Messages: []types.Message{
		{ID: "answer", Role: types.RoleTool, ToolCallID: call, Content: "cancelled", Error: "cancelled"},
		{ID: "u2", Role: types.RoleUser, Content: "next"}}}
	if _, err := s.start(gone, in, acp.PromptRequest{Prompt: []acp.ContentBlock{acp.TextBlock("next")}}); !errors.Is(err, context.Canceled) {
		t.Fatalf("start: %v, want the request's cancellation", err)
	}
	if a := <-asked; a.Tool == nil || a.Tool.ID != "answer" {
		t.Fatalf("the call was answered %+v, want the client's answer", a)
	}
	s.emit(s.tr.Update(acp.SessionNotification{Update: acp.SessionUpdate{AgentMessageChunk: &acp.SessionUpdateAgentMessageChunk{Content: acp.TextBlock("after")}}}))
	s.emit(s.tr.Finish(acp.PromptResponse{StopReason: acp.StopReasonCancelled}))

	at := func(want func(agui.Message) bool) int { return slices.IndexFunc(s.messages, want) }
	asking := at(func(m agui.Message) bool { return m["role"] == "assistant" && m["toolCalls"] != nil })
	answer := at(func(m agui.Message) bool { return m["id"] == "answer" })
	after := at(func(m agui.Message) bool { return m["content"] == "after" })
	if asking < 0 || answer < asking || after < answer {
		t.Errorf("the call at %d, its answer at %d, the turn's later text at %d, want that order: %v", asking, answer, after, s.messages)
	}
	if n := len(s.messages) - len(slices.DeleteFunc(slices.Clone(s.messages), func(m agui.Message) bool { return m["toolCallId"] == call })); n != 1 {
		t.Errorf("the history has %d tool messages for the call, want 1: %v", n, s.messages)
	}
}
