package agent

import (
	"encoding/json"
	"testing"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"

	"github.com/Lakeshore-Labs/harness-ui/internal/agui"
)

// TestSteeredSnapshot: a steered message in a run also comes as the conversation so far
// (MESSAGES_SNAPSHOT): the transcript before the run, the run's messages, then the steered one.
func TestSteeredSnapshot(t *testing.T) {
	s := &session{tr: agui.New("s"), messages: []agui.Message{{"id": "u1", "role": "user", "content": "count"}}}
	s.last = &run{id: "r1", wake: make(chan struct{})}
	out, _ := s.tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"})
	s.emit(out)
	s.emit(s.tr.Update(acp.SessionNotification{Update: acp.SessionUpdate{
		AgentMessageChunk: &acp.SessionUpdateAgentMessageChunk{Content: acp.TextBlock("one")},
	}}))
	s.emit(s.tr.Steered([]acp.ContentBlock{acp.TextBlock("stop")}))

	snap, ok := s.last.events[len(s.last.events)-1].(*events.MessagesSnapshotEvent)
	if !ok {
		t.Fatalf("last event %s, want MESSAGES_SNAPSHOT", s.last.events[len(s.last.events)-1].Type())
	}
	got, _ := json.Marshal(snap.Messages)
	want := `[{"id":"u1","role":"user","content":"count"},{"id":"r1-1","role":"assistant","content":"one"},{"id":"r1-2","role":"user","content":"stop"}]`
	if string(got) != want {
		t.Errorf("snapshot %s\nwant     %s", got, want)
	}
}

// The snapshot stays inside the run when the same output ends it.
func TestSteeredSnapshotInRun(t *testing.T) {
	s := &session{tr: agui.New("s")}
	s.last = &run{id: "r1", wake: make(chan struct{})}
	out, _ := s.tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"})
	s.emit(out)
	steered := s.tr.Steered([]acp.ContentBlock{acp.TextBlock("stop")})
	s.emit(append(steered, s.tr.Finish(acp.PromptResponse{StopReason: acp.StopReasonEndTurn})...))
	es := s.last.events
	if _, ok := es[len(es)-1].(*events.RunFinishedEvent); !ok {
		t.Fatalf("last event %s, want RUN_FINISHED", es[len(es)-1].Type())
	}
	if _, ok := es[len(es)-2].(*events.MessagesSnapshotEvent); !ok {
		t.Errorf("event before RUN_FINISHED is %s, want MESSAGES_SNAPSHOT", es[len(es)-2].Type())
	}
}

// While a steer is unanswered the agent's updates are held; drained, they come in order, before
// what follows them (here the turn's end, as prompt does).
func TestHeldUpdates(t *testing.T) {
	s := &session{tr: agui.New("s"), stateWake: make(chan struct{})}
	s.last = &run{id: "r1", wake: make(chan struct{})}
	s.prompting = true
	out, _ := s.tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"})
	s.emit(out)
	s.steering = 1
	n := len(s.last.events)
	s.update(acp.SessionNotification{Update: acp.SessionUpdate{AgentMessageChunk: &acp.SessionUpdateAgentMessageChunk{Content: acp.TextBlock("a")}}})
	if len(s.last.events) != n {
		t.Fatalf("an update went out while a steer was unanswered")
	}
	s.mu.Lock()
	s.drain()
	s.emit(s.tr.Finish(acp.PromptResponse{StopReason: acp.StopReasonEndTurn}))
	s.mu.Unlock()
	var kinds []events.EventType
	for _, e := range s.last.events[n:] {
		kinds = append(kinds, e.Type())
	}
	if len(kinds) < 2 || kinds[0] != events.EventTypeTextMessageStart || kinds[len(kinds)-1] != events.EventTypeRunFinished {
		t.Errorf("events %v: want the held text, then RUN_FINISHED", kinds)
	}
}

// A restated conversation is the snapshot, then each MCP app's activity again: AG-UI's ToolMessage
// has no field for the app its call shows (claude-32-steer-app).
func TestRestatedApps(t *testing.T) {
	app := map[string]any{"toolCallId": "c1", "serverId": "basic", "resourceUri": "ui://get-time/mcp-app.html"}
	out := restated([]agui.Message{
		{"id": "u1", "role": "user", "content": "time?"},
		{"id": "a1", "role": "activity", "activityType": "acp:terminal", "content": map[string]any{}},
		{"id": "m1", "role": "activity", "activityType": "mcp-apps", "content": app},
	})
	if len(out) != 2 {
		t.Fatalf("events %d, want the snapshot and the app's activity", len(out))
	}
	if _, ok := out[0].(*events.MessagesSnapshotEvent); !ok {
		t.Errorf("first %T, want MESSAGES_SNAPSHOT", out[0])
	}
	a, ok := out[1].(*events.ActivitySnapshotEvent)
	if !ok || a.MessageID != "m1" || a.ActivityType != "mcp-apps" || a.Content.(map[string]any)["serverId"] != "basic" {
		t.Errorf("then %+v, want m1's mcp-apps activity", out[1])
	}
}

// An agent that echoes a steered message before it answers (dsh-acp) shows it once, as one that
// doesn't (#91).
func TestSteerEcho(t *testing.T) {
	s := &session{tr: agui.New("s"), stateWake: make(chan struct{})}
	s.last = &run{id: "r1", wake: make(chan struct{})}
	s.prompting = true
	out, _ := s.tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"})
	s.emit(out)
	s.steering = 1
	stop := []acp.ContentBlock{acp.TextBlock("stop")}
	s.update(acp.SessionNotification{Update: acp.SessionUpdate{UserMessageChunk: &acp.SessionUpdateUserMessageChunk{Content: stop[0]}}})
	s.update(acp.SessionNotification{Update: acp.SessionUpdate{AgentMessageChunk: &acp.SessionUpdateAgentMessageChunk{Content: acp.TextBlock("ok")}}})
	s.mu.Lock()
	s.answered(stop, true)
	s.mu.Unlock()
	users := 0
	for _, m := range agui.Messages(s.last.events) {
		if m["role"] == "user" {
			users++
		}
	}
	if users != 1 {
		t.Errorf("user messages %d, want the steered one once", users)
	}
}
