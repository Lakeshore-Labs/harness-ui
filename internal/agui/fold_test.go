package agui

import (
	"encoding/json"
	"testing"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
)

// TestFoldAgain: as @ag-ui/client's reducer, a tool call sent again updates it and a result sent
// again replaces it in place; a piece folds onto the history before it as the whole would.
func TestFoldAgain(t *testing.T) {
	es := []events.Event{
		events.NewToolCallStartEvent("c", "Read", events.WithParentMessageID("m")),
		events.NewToolCallStartEvent("c", "Write", events.WithParentMessageID("m")),
		events.NewToolCallResultEvent("r", "c", "first"),
		events.NewTextMessageStartEvent("t", events.WithRole("assistant")),
		events.NewToolCallResultEvent("r", "c", "second"),
	}
	whole, _ := json.Marshal(Messages(es))
	want := `[{"id":"m","role":"assistant","toolCalls":[{"function":{"arguments":"","name":"Write"},"id":"c","type":"function"}]},{"content":"second","id":"r","role":"tool","toolCallId":"c"},{"content":"","id":"t","role":"assistant"}]`
	if string(whole) != want {
		t.Errorf("got  %s\nwant %s", whole, want)
	}
	pieces, _ := json.Marshal(Fold(Fold(nil, es[:3]), es[3:]))
	if string(pieces) != want {
		t.Errorf("in pieces %s", pieces)
	}
}
