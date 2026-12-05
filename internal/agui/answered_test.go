package agui

import (
	"testing"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
)

// Answered takes the calls only when the tool messages answer every request the client was shown.
func TestAnswered(t *testing.T) {
	for _, c := range []struct {
		name               string
		answer             bool // the messages answer the shown call
		permission, unseen bool // also open: a permission the client was shown; a call that came after the run finished
		late               bool // also open: a permission that came after the run finished
		want               int  // answers taken
		left               int  // requests still open
	}{
		{"the shown call is answered", true, false, false, false, 1, 0},
		{"the shown call is not answered", false, false, false, false, 0, 1},
		{"a permission the client was shown is also open", true, true, false, false, 0, 2},
		{"a call the client was never shown is also open", true, false, true, false, 1, 1},
		{"a permission the client was never shown is also open", true, false, false, true, 1, 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			tr := New("s")
			tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "r"})
			shown, _ := tr.AppToolCall("pick", nil, "") // the run finishes with it pending: the client is shown it
			if c.permission || c.late {
				tr.Permission(acp.RequestPermissionRequest{ToolCall: acp.ToolCallUpdate{ToolCallId: "write"}})
			}
			if c.permission { // a run that answers nothing ends naming both
				tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "r2"})
			}
			if tr.Running() {
				t.Fatal("the run did not finish with the requests pending")
			}
			for _, p := range tr.pending {
				if p.shown == c.late && p.call == nil {
					t.Fatalf("the permission is shown: %t, want %t", p.shown, !c.late)
				}
			}
			if c.unseen {
				tr.AppToolCall("pick", []byte(`{"n":2}`), "")
			}
			var messages []types.Message
			if c.answer {
				messages = append(messages, types.Message{Role: types.RoleTool, ToolCallID: shown})
			}
			if got := tr.Answered(messages); len(got) != c.want || c.want == 1 && got[shown].Tool == nil {
				t.Errorf("took %v, want %d answers", got, c.want)
			}
			if len(tr.pending) != c.left {
				t.Errorf("%d requests still open, want %d", len(tr.pending), c.left)
			}
		})
	}
}

// AwaitsCalls is true while the turn waits only on frontend calls the client was shown.
func TestAwaitsCalls(t *testing.T) {
	permission := acp.RequestPermissionRequest{ToolCall: acp.ToolCallUpdate{ToolCallId: "write"}}
	for _, c := range []struct {
		name string
		open func(*Translator)
		want bool
	}{
		{"nothing is open", func(*Translator) {}, false},
		{"a call the client was shown", func(tr *Translator) { tr.AppToolCall("pick", nil, "") }, true},
		{"and a call that came after the run finished", func(tr *Translator) {
			tr.AppToolCall("pick", nil, "")
			tr.AppToolCall("pick", []byte(`{"n":2}`), "")
		}, true},
		{"and a permission the client was shown", func(tr *Translator) {
			tr.AppToolCall("pick", nil, "")
			tr.Permission(permission)
			tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "r2"}) // ends naming both
		}, false},
		{"and a permission that came after the run finished", func(tr *Translator) {
			tr.AppToolCall("pick", nil, "")
			tr.Permission(permission) // no run is open: the client is not shown it
		}, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			tr := New("s")
			tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "r"})
			c.open(tr)
			if got := tr.AwaitsCalls(); got != c.want {
				t.Errorf("AwaitsCalls() = %t, want %t (run open: %t, %d requests)", got, c.want, tr.Running(), len(tr.pending))
			}
		})
	}
}
