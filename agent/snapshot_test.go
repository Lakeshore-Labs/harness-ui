package agent

import (
	"bytes"
	"encoding/json"
	"testing"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/encoding/sse"
	acp "github.com/coder/acp-go-sdk"

	"github.com/Lakeshore-Labs/harness-ui/internal/agui"
)

// Every message restated as MESSAGES_SNAPSHOT passes AG-UI's SSE encoder validation, including
// client tool answers whose content was omitted (e.g. a failed call carrying only error) or given
// as content parts (e.g. a screenshot, which stays intact in the transcript for thread restore).
func TestSnapshotEncodesInvalidContent(t *testing.T) {
	var screenshot types.Message
	if err := json.Unmarshal([]byte(`{"id":"t-parts","role":"tool","toolCallId":"c-parts","content":[
		{"type":"text","text":"shot"},
		{"type":"image","source":{"type":"data","value":"iVBORw0K","mimeType":"image/png"}}]}`), &screenshot); err != nil {
		t.Fatal(err)
	}
	var userParts types.Message
	if err := json.Unmarshal([]byte(`{"id":"u-parts","role":"user","content":[{"type":"text","text":"hi"}]}`), &userParts); err != nil {
		t.Fatal(err)
	}
	transcript := []agui.Message{
		message(types.Message{ID: "u-nil", Role: types.RoleUser}),
		message(userParts),
		message(types.Message{ID: "a-calls", Role: types.RoleAssistant, ToolCalls: []types.ToolCall{{ID: "c-nil", Type: "function", Function: types.FunctionCall{Name: "pick"}}}}),
		message(types.Message{ID: "t-nil", Role: types.RoleTool, ToolCallID: "c-nil", Error: "failed"}),
		message(types.Message{ID: "t-empty", Role: types.RoleTool, ToolCallID: "c-empty", Content: ""}),
		message(screenshot),
		message(types.Message{ID: "r-nil", Role: types.RoleReasoning}),
		message(types.Message{ID: "s-nil", Role: types.RoleSystem}),
		message(types.Message{ID: "d-nil", Role: types.RoleDeveloper}),
		{"id": "act-nil", "role": "activity", "activityType": "acp:tool"},
	}

	out := restated(transcript)
	var buf bytes.Buffer
	w := sse.NewSSEWriter()
	for _, e := range out {
		if err := w.WriteEvent(t.Context(), &buf, e); err != nil {
			t.Fatalf("WriteEvent(%s): %v", e.Type(), err)
		}
	}

	snap := out[0].(*events.MessagesSnapshotEvent)
	byID := map[string]events.Message{}
	for _, m := range snap.Messages {
		byID[m.ID] = m
	}
	if s, ok := byID["t-nil"].ContentString(); !ok || s != "" || byID["t-nil"].Error != "failed" {
		t.Errorf("t-nil = %+v, want empty string content and error preserved", byID["t-nil"])
	}
	if s, ok := byID["t-empty"].ContentString(); !ok || s != "" {
		t.Errorf("t-empty = %+v, want empty string content", byID["t-empty"])
	}
	if s, ok := byID["t-parts"].ContentString(); !ok || s == "" {
		t.Errorf("t-parts = %+v, want JSON string content", byID["t-parts"])
	}
	if _, ok := transcript[5]["content"].([]any); !ok {
		t.Errorf("transcript t-parts content = %T, want original parts slice preserved", transcript[5]["content"])
	}
	if parts, ok := byID["u-parts"].ContentInputContents(); !ok || len(parts) != 1 || parts[0].Text != "hi" {
		t.Errorf("u-parts = %+v, want user input content parts preserved", byID["u-parts"])
	}
	if byID["a-calls"].Content != nil {
		t.Errorf("a-calls content = %#v, want nil preserved for assistant tool-call message", byID["a-calls"].Content)
	}
}

// A session that recorded a client tool answer with missing content (a failed call carrying only
// error) or multimodal content parts still encodes MESSAGES_SNAPSHOT cleanly on a later restate
// (steer or post-pause history restatement).
func TestRestatedAfterToolAnswerEncodes(t *testing.T) {
	s := &session{tr: agui.New("s"), asked: map[string]chan agui.Answer{}, stateWake: make(chan struct{})}
	s.last = &run{id: "r1", wake: make(chan struct{})}
	out, _ := s.tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"})
	s.emit(out)
	call, out := s.tr.AppToolCall("pick", nil, "")
	s.emit(out) // finishes r1 with call pending

	// r2: the client answers the tool call with only error (no content field) as JSON over the wire.
	var answer types.Message
	if err := json.Unmarshal([]byte(`{"id":"ans-1","role":"tool","toolCallId":"`+call+`","error":"tool failed"}`), &answer); err != nil {
		t.Fatal(err)
	}
	s.prompting = true
	s.asked[call] = make(chan agui.Answer, 1)
	r2, err := s.start(t.Context(), types.RunAgentInput{
		ThreadID: "t",
		RunID:    "r2",
		Messages: []types.Message{answer},
	}, acp.PromptRequest{})
	if err != nil {
		t.Fatalf("start r2: %v", err)
	}

	// Steering r2 emits MESSAGES_SNAPSHOT containing the prior tool answer.
	s.emit(s.tr.Steered([]acp.ContentBlock{acp.TextBlock("try again")}))

	var buf bytes.Buffer
	w := sse.NewSSEWriter()
	var sawSnapshot bool
	for _, e := range r2.events {
		if e.Type() == events.EventTypeMessagesSnapshot {
			sawSnapshot = true
		}
		if err := w.WriteEvent(t.Context(), &buf, e); err != nil {
			t.Fatalf("WriteEvent(%s): %v", e.Type(), err)
		}
	}
	if !sawSnapshot {
		t.Fatalf("expected MESSAGES_SNAPSHOT in %v", r2.events)
	}
}
