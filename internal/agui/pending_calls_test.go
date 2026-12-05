package agui

import (
	"testing"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
)

func TestPendingPageCalls(t *testing.T) {
	for _, tc := range []struct {
		name                     string
		approve, stale, parallel bool
		want                     bool
	}{
		{"another eligible call arrived between runs", false, false, true, true},
		{"unanswered browser click", false, false, false, true},
		{"another tab saw an older click", false, true, false, false},
		{"a permission is also waiting", true, false, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tr := New("s")
			tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "r"})
			id, _ := tr.AppToolCall("browser_click", nil, "click1")
			if tc.parallel {
				tr.AppToolCall("browser_click", nil, "click2")
			}
			if tc.approve {
				tr.Permission(acp.RequestPermissionRequest{ToolCall: acp.ToolCallUpdate{ToolCallId: "write"}})
			}
			previous := id
			if tc.stale {
				id = "earlier"
			}
			messages := []types.Message{{Role: types.RoleAssistant, ToolCalls: []types.ToolCall{{ID: previous}}}, {Role: types.RoleUser, Content: "click again"}, {Role: types.RoleAssistant, ToolCalls: []types.ToolCall{{ID: id}}}, {Role: types.RoleUser, Content: "continue"}}
			pending := tr.PendingAppCalls(func(name string) bool { return name == "browser_click" })
			if got := pending.SeenIn(messages); got != tc.want {
				t.Fatalf("saw all pending calls = %t, want %t", got, tc.want)
			}
		})
	}
}
