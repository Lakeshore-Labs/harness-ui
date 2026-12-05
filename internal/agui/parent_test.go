package agui

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
)

// TestToolCallParent checks every recording: each TOOL_CALL_START names its assistant message
// (parentMessageId), never one from before the user's latest message, and the history, folded run
// by run as the server folds it, holds the call in that message, with no assistant message twice.
// Without a parent, react-ag-ui shows an answer that starts with a tool call under a placeholder
// id, then renames it at the first text, remounting the message (and any MCP app frame in it).
func TestToolCallParent(t *testing.T) {
	goldens, _ := filepath.Glob("testdata/*.jsonl")
	for _, path := range goldens {
		name := strings.TrimSuffix(filepath.Base(path), ".jsonl")
		t.Run(name, func(t *testing.T) {
			evs := translate(t, filepath.Join(traffic, name))
			parents := map[string]string{}
			started := map[string]int{} // message id -> where it opened (its TEXT_MESSAGE_START, or the call naming it first)
			lastUser := -1              // the latest user message's position
			var runs [][]events.Event
			for i, e := range evs {
				switch e := e.(type) {
				case *events.RunStartedEvent:
					runs = append(runs, nil)
				case *events.TextMessageStartEvent:
					started[e.MessageID] = i
					if e.Role != nil && *e.Role == "user" {
						lastUser = i
					}
				case *events.ToolCallStartEvent:
					if e.ParentMessageID == nil {
						t.Errorf("TOOL_CALL_START %s has no parentMessageId", e.ToolCallID)
						continue
					}
					parents[e.ToolCallID] = *e.ParentMessageID
					if _, ok := started[*e.ParentMessageID]; !ok { // a message the call opens
						started[*e.ParentMessageID] = i
					}
					if at := started[*e.ParentMessageID]; at < lastUser {
						t.Errorf("tool call %s names %s, from before the user's message", e.ToolCallID, *e.ParentMessageID)
					}
				}
				if len(runs) == 0 {
					runs = append(runs, nil)
				}
				runs[len(runs)-1] = append(runs[len(runs)-1], e)
			}
			seen := map[string]bool{}
			for _, run := range runs {
				for _, m := range Messages(run) {
					if m["role"] != "assistant" {
						continue
					}
					id := m["id"].(string)
					if seen[id] {
						t.Errorf("assistant message %s is in the history twice", id)
					}
					seen[id] = true
					calls, _ := m["toolCalls"].([]any)
					for _, c := range calls {
						cid := c.(map[string]any)["id"].(string)
						if p := parents[cid]; p != id {
							t.Errorf("tool call %s is in message %s, its parentMessageId is %s", cid, id, p)
						}
					}
				}
			}
		})
	}
}
