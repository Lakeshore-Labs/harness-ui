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
		permission, unseen bool // also open: a permission; a call that came after the run finished
		want               int  // answers taken
		left               int  // requests still open
	}{
		{"the shown call is answered", true, false, false, 1, 0},
		{"the shown call is not answered", false, false, false, 0, 1},
		{"a permission is also open", true, true, false, 0, 2},
		{"a call the client was never shown is also open", true, false, true, 1, 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			tr := New("s")
			tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "r"})
			if c.permission { // before the call: both are open when the run finishes
				tr.Permission(acp.RequestPermissionRequest{ToolCall: acp.ToolCallUpdate{ToolCallId: "write"}})
			}
			shown, _ := tr.AppToolCall("pick", nil, "")
			if c.permission && tr.Running() {
				t.Fatal("the run did not finish on the permission")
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
