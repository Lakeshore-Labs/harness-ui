package agui

import (
	"testing"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
)

// TestChildElicitation: a form a child session asks for is the child's interrupt (subagentRunId),
// and the run ends on it with the child's segment suspended on it.
func TestChildElicitation(t *testing.T) {
	tr := New("p")
	tr.Start(types.RunAgentInput{ThreadID: "p", RunID: "r"})
	var running acp.Patch[acp.StateUpdate]
	running.UnmarshalJSON([]byte(`{"state":"running"}`))
	tr.Update(acp.SessionNotification{SessionId: "p", Update: acp.SessionUpdate{SubagentUpdate: &acp.SessionSubagentUpdate{SessionId: "c", State: running}}})
	id, out := tr.Elicitation(acp.CreateElicitationForm{Message: "name?", Session: &acp.ElicitationSessionScope{SessionId: "c"}})
	var suspended, finished bool
	for _, e := range out {
		switch e := e.(type) {
		case *events.SubagentFinishedEvent:
			suspended = e.SubagentRunID == "c" && e.Outcome != nil && len(e.Outcome.InterruptIDs) == 1 && e.Outcome.InterruptIDs[0] == id
		case *events.RunFinishedEvent:
			finished = e.Outcome != nil && len(e.Outcome.Interrupts) == 1 && e.Outcome.Interrupts[0].SubagentRunID == "c"
		}
	}
	if !suspended || !finished {
		t.Fatalf("suspended %v, the run's interrupt the child's %v: %v", suspended, finished, out)
	}
}

// TestSubagentName: a child the parent names no title for is named as Zed names it, by its own
// session's title, else "Subagent": AG-UI's SUBAGENT_STARTED must have a name (an empty one stops
// the stream).
func TestSubagentName(t *testing.T) {
	started := func(updates ...acp.SessionNotification) string {
		tr := New("p")
		tr.Start(types.RunAgentInput{ThreadID: "p", RunID: "r"})
		var running acp.Patch[acp.StateUpdate]
		running.UnmarshalJSON([]byte(`{"state":"running"}`))
		tr.Update(acp.SessionNotification{SessionId: "p", Update: acp.SessionUpdate{SubagentUpdate: &acp.SessionSubagentUpdate{SessionId: "c"}}})
		for _, u := range updates {
			tr.Update(u)
		}
		for _, e := range tr.Update(acp.SessionNotification{SessionId: "p", Update: acp.SessionUpdate{SubagentUpdate: &acp.SessionSubagentUpdate{SessionId: "c", State: running}}}) {
			if s, ok := e.(*events.SubagentStartedEvent); ok {
				if err := s.Validate(); err != nil {
					t.Fatal(err)
				}
				return s.Name
			}
		}
		return ""
	}
	if got := started(); got != "Subagent" {
		t.Errorf("no title: %q", got)
	}
	var title acp.Patch[string]
	title.UnmarshalJSON([]byte(`"Check the build"`))
	if got := started(acp.SessionNotification{SessionId: "c", Update: acp.SessionUpdate{SessionInfoUpdate: &acp.SessionSessionInfoUpdate{Title: title}}}); got != "Check the build" {
		t.Errorf("the child's own title: %q", got)
	}
}

// TestChildStateStaysTheChilds: a child session's config options during a run send no state:
// AG-UI has one state document per run ("There is no such thing as per-subagent state"), and an
// attributed delta patches it like any other, so the page would take the child's options for the
// thread's and its next run would set them on the thread. The parent's state and its config
// changes are the thread's; the child keeps its own.
func TestChildStateStaysTheChilds(t *testing.T) {
	option := func(v string) []acp.SessionConfigOption {
		return []acp.SessionConfigOption{{Select: &acp.SessionConfigOptionSelect{Id: "effort", Name: "Effort", Type: "select", CurrentValue: acp.SessionConfigValueId(v),
			Options: acp.SessionConfigSelectOptions{Ungrouped: &acp.SessionConfigSelectOptionsUngrouped{{Value: "default", Name: "Default"}, {Value: "medium", Name: "Medium"}}}}}}
	}
	tr := New("p")
	tr.Configure(option("default"))
	tr.Start(types.RunAgentInput{ThreadID: "p", RunID: "r"})
	tr.Update(acp.SessionNotification{SessionId: "p", Update: acp.SessionUpdate{SubagentUpdate: &acp.SessionSubagentUpdate{SessionId: "c"}}})
	for _, e := range tr.Update(acp.SessionNotification{SessionId: "c", Update: acp.SessionUpdate{ConfigOptionUpdate: &acp.SessionConfigOptionUpdate{ConfigOptions: option("medium")}}}) {
		if _, ok := e.(*events.StateDeltaEvent); ok {
			t.Errorf("the child's options went into the run's state: %+v", e)
		}
	}
	if got := values(tr.State().ConfigOptions)["effort"]; got != "default" {
		t.Errorf("the thread's effort is %q, want default", got)
	}
	if got := values(tr.children["c"].tr.state.ConfigOptions)["effort"]; got != "medium" {
		t.Errorf("the child's effort is %q, want its own, medium", got)
	}
	page := map[string]any{"configOptions": []any{map[string]any{"id": "effort", "currentValue": "default"}}}
	if changes := tr.ConfigChanges(types.RunAgentInput{State: page}); len(changes) != 0 {
		t.Errorf("the thread's own options read as changes: %+v", changes)
	}
}

// unannotated is a prompt without the annotations the bridge sets on its own blocks.
func unannotated(blocks []acp.ContentBlock) []acp.ContentBlock {
	out := make([]acp.ContentBlock, len(blocks))
	for i, b := range blocks {
		if b.Text != nil {
			t := *b.Text
			t.Annotations = nil
			b.Text = &t
		}
		out[i] = b
	}
	return out
}

// TestForModel: the context the bridge adds to a prompt is for the model (annotations audience
// assistant), and a replay of it (session/load) is left out of the user's message, while the
// user's own words stay.
func TestForModel(t *testing.T) {
	req := Prompt(types.RunAgentInput{
		Messages: []types.Message{{ID: "u", Role: types.RoleUser, Content: "Say hello."}},
		Context:  []types.Context{{Description: "The page the user is looking at", Value: "harness-ui"}},
	})
	if len(req.Prompt) != 2 || onlyForModel(req.Prompt[0]) || !onlyForModel(req.Prompt[1]) {
		t.Fatalf("prompt %+v", req.Prompt)
	}
	tr := New("s")
	tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "history"})
	var out []events.Event
	for _, b := range req.Prompt {
		out = append(out, tr.Update(acp.SessionNotification{SessionId: "s", Update: acp.SessionUpdate{UserMessageChunk: &acp.SessionUpdateUserMessageChunk{Content: b}}})...)
	}
	out = append(out, tr.Finish(acp.PromptResponse{StopReason: acp.StopReasonEndTurn})...)
	msgs := Messages(out)
	if len(msgs) != 1 || msgs[0]["content"] != "Say hello." {
		t.Fatalf("replayed %v", msgs)
	}
}
