package agent

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/Lakeshore-Labs/harness-ui/internal/agui"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
)

// A turn that ends while its run waits for the user (cancelled during an approval) adds nothing
// to that finished run's stream, and the thread's history still has all of it.
func TestTurnEndsWhilePaused(t *testing.T) {
	s := &session{tr: agui.New("s"), stateWake: make(chan struct{})}
	r := &run{id: "r1", wake: make(chan struct{})}
	s.last = r
	var all []events.Event // what the run's stream held before: the history's source
	emit := func(out []events.Event) { all = append(all, out...); s.emit(out) }
	out, _ := s.tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"})
	emit(out)
	emit(s.tr.Update(acp.SessionNotification{Update: acp.SessionUpdate{ToolCall: &acp.SessionUpdateToolCall{ToolCallId: "c", Title: "Write"}}}))
	_, out = s.tr.Permission(acp.RequestPermissionRequest{ToolCall: acp.ToolCallUpdate{ToolCallId: "c"}}) // the run ends on the interrupt
	emit(out)
	finished := len(r.events)
	emit(s.tr.Update(acp.SessionNotification{Update: acp.SessionUpdate{AgentMessageChunk: &acp.SessionUpdateAgentMessageChunk{Content: acp.TextBlock("held")}}}))
	if s.last != r {
		t.Fatal("an update held while paused moved the paused run into the history: a reload would not rejoin it")
	}
	emit(s.tr.Finish(acp.PromptResponse{StopReason: acp.StopReasonCancelled}))

	if len(r.events) != finished {
		t.Errorf("the finished run's stream got %d more events", len(r.events)-finished)
	}
	got, _ := json.Marshal(s.messages)
	want, _ := json.Marshal(agui.Messages(all))
	if string(got) != string(want) {
		t.Errorf("history %s, want %s", got, want)
	}

	// The user answers the approval still on their screen: the next run restates the history
	// (MESSAGES_SNAPSHOT, with the call's result) and passes over the stale answer.
	var interrupt string
	for _, e := range all {
		if f, ok := e.(*events.RunFinishedEvent); ok && f.Outcome != nil && len(f.Outcome.Interrupts) > 0 {
			interrupt = f.Outcome.Interrupts[0].ID
		}
	}
	next, err := s.start(t.Context(), types.RunAgentInput{ThreadID: "t", RunID: "r2",
		Resume: []types.ResumeEntry{{InterruptID: interrupt, Status: types.ResumeStatusResolved}}}, acp.PromptRequest{})
	if err != nil {
		t.Fatal(err)
	}
	var kinds []events.EventType
	for _, e := range next.events {
		kinds = append(kinds, e.Type())
	}
	if want := []events.EventType{events.EventTypeRunStarted, events.EventTypeStateSnapshot, events.EventTypeMessagesSnapshot, events.EventTypeRunFinished}; !slices.Equal(kinds, want) {
		t.Fatalf("next run %v, want %v", kinds, want)
	}
	if snap, _ := json.Marshal(next.events[2]); !strings.Contains(string(snap), `"toolCallId":"c"`) {
		t.Errorf("the restated history lacks the call's result: %s", snap)
	}
}
