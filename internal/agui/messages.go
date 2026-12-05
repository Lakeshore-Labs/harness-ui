package agui

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"reflect"
	"slices"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	acp "github.com/coder/acp-go-sdk"
)

// Message is an AG-UI message as JSON.
type Message = map[string]any

// Messages folds AG-UI events into the messages a client restores a thread from: user and
// assistant text, the assistant's tool calls, tool results, reasoning, activities. Everything
// else (runs, state) is ignored.
func Messages(es []events.Event) []Message { return Fold(nil, es) }

// Fold applies AG-UI events to the messages so far, as @ag-ui/client's reducer applies a run's
// events to the agent's messages: a later event can name an earlier message (a tool call's
// parent, a result placed after its call). The messages given are not changed.
// ponytail: copies them whole on every fold; copy only the messages it changes if it shows.
func Fold(prev []Message, es []events.Event) []Message {
	var out []Message
	if len(prev) > 0 {
		raw, err := json.Marshal(prev)
		if err == nil {
			err = json.Unmarshal(raw, &out)
		}
		if err != nil { // the history is JSON from events: this does not happen
			slog.Error("harness-ui: the thread's history could not be copied", "err", err)
			out = slices.Clone(prev)
		}
	}
	byID := map[string]Message{}
	calls := map[string]map[string]any{} // tool call id -> its function {name, arguments}
	results := map[string]Message{}      // tool call id -> its tool message
	for _, m := range out {
		byID[fmt.Sprint(m["id"])] = m
		if m["role"] == "tool" {
			results[fmt.Sprint(m["toolCallId"])] = m
		}
		list, _ := m["toolCalls"].([]any)
		for _, c := range list {
			if c, ok := c.(map[string]any); ok {
				calls[fmt.Sprint(c["id"])], _ = c["function"].(map[string]any)
			}
		}
	}
	add := func(m Message) {
		out = append(out, m)
		byID[m["id"].(string)] = m
	}
	for _, e := range es {
		add := func(m Message) { // a subagent's message is attributed to it (AG-UI's BaseMessage.subagentRunId)
			if id := subagentOf(e); id != "" {
				m["subagentRunId"] = id
			}
			add(m)
		}
		switch e := e.(type) {
		case *events.TextMessageStartEvent:
			role := "assistant"
			if e.Role != nil {
				role = *e.Role
			}
			add(Message{"id": e.MessageID, "role": role, "content": ""})
		case *events.TextMessageContentEvent:
			if m := byID[e.MessageID]; m != nil {
				m["content"] = m["content"].(string) + e.Delta
			}
		case *events.ReasoningMessageStartEvent:
			add(Message{"id": e.MessageID, "role": "reasoning", "content": ""})
		case *events.ReasoningMessageContentEvent:
			if m := byID[e.MessageID]; m != nil {
				m["content"] = m["content"].(string) + e.Delta
			}
		case *events.ToolCallStartEvent:
			// A tool call belongs to its parent message (@ag-ui/client's rule), else to the
			// assistant message it follows (events recorded before the bridge sent a parent).
			var m Message
			switch n := len(out); {
			case e.ParentMessageID != nil && byID[*e.ParentMessageID]["role"] == "assistant":
				m = byID[*e.ParentMessageID]
			case e.ParentMessageID != nil:
				m = Message{"id": *e.ParentMessageID, "role": "assistant"}
				add(m)
			case n > 0 && out[n-1]["role"] == "assistant":
				m = out[n-1]
			default:
				m = Message{"id": e.ToolCallID + "-message", "role": "assistant"}
				add(m)
			}
			if fn := calls[e.ToolCallID]; fn != nil { // a call sent again updates it (the reducer's rule)
				fn["name"] = e.ToolCallName
				continue
			}
			fn := map[string]any{"name": e.ToolCallName, "arguments": ""}
			calls[e.ToolCallID] = fn
			list, _ := m["toolCalls"].([]any)
			m["toolCalls"] = append(list, map[string]any{"id": e.ToolCallID, "type": "function", "function": fn})
		case *events.ToolCallArgsEvent:
			if fn := calls[e.ToolCallID]; fn != nil {
				fn["arguments"] = fn["arguments"].(string) + e.Delta
			}
		case *events.ActivitySnapshotEvent:
			switch {
			case e.ActivityType == "acp:notice": // for the user at the time, not part of the history
			case byID[e.MessageID] != nil: // a snapshot of an activity already there replaces it (AG-UI), an
				// MCP app's too: restated after a MESSAGES_SNAPSHOT (agent/session.go)
				byID[e.MessageID]["content"] = e.Content
			case e.ActivityType == "mcp-apps":
				// Restored, a client reads an MCP App from its tool message, not this activity
				// (react-ag-ui's history: the message's structuredContent and _meta.ui.resourceUri).
				if app, _ := e.Content.(map[string]any); app != nil && results[fmt.Sprint(app["toolCallId"])] != nil {
					mcpResult(results[fmt.Sprint(app["toolCallId"])], app)
				}
				add(Message{"id": e.MessageID, "role": "activity", "activityType": e.ActivityType, "content": e.Content})
			default:
				add(Message{"id": e.MessageID, "role": "activity", "activityType": e.ActivityType, "content": e.Content})
			}
		case *events.ToolCallResultEvent:
			m := Message{"id": e.MessageID, "role": "tool", "toolCallId": e.ToolCallID, "content": e.Content}
			if id := subagentOf(e); id != "" {
				m["subagentRunId"] = id
			}
			if len(e.Metadata) > 0 {
				m["metadata"] = e.Metadata
			}
			// A failed ACP call is a tool message with an error (AG-UI's ToolMessage.error, which
			// TOOL_CALL_RESULT lacks): its result text. react-ag-ui shows it as the part's isError.
			if v, _ := e.Metadata["acp"].(acpView); v.Status == acp.ToolCallStatusFailed {
				m["error"] = e.Content
			}
			if i := slices.IndexFunc(out, func(o Message) bool { return o["id"] == e.MessageID && o["role"] == "tool" }); i >= 0 {
				out[i], byID[e.MessageID], results[e.ToolCallID] = m, m, m // a result sent again replaces it in place
				continue
			}
			// After the message holding its call, past the results and activities already there, as
			// @ag-ui/client's reducer places it; at the end if no message holds it.
			at := len(out)
			for i := len(out) - 1; i >= 0; i-- {
				if holds(out[i], e.ToolCallID) {
					for at = i + 1; at < len(out) && (out[at]["role"] == "tool" || out[at]["role"] == "activity"); at++ {
					}
					break
				}
			}
			out = slices.Insert(out, at, m)
			byID[e.MessageID] = m
			results[e.ToolCallID] = m
		}
	}
	return out
}

// holds reports whether an assistant message holds tool call id.
func holds(m Message, id string) bool {
	calls, _ := m["toolCalls"].([]any)
	return m["role"] == "assistant" && slices.ContainsFunc(calls, func(c any) bool { return c.(map[string]any)["id"] == id })
}

// mcpResult gives a tool message the MCP App its call shows (an mcp-apps activity's content): the
// app's MCP result's structuredContent, isError and _meta, with the app's ui.resourceUri.
func mcpResult(m Message, app map[string]any) {
	var r struct {
		StructuredContent any            `json:"structuredContent"`
		IsError           *bool          `json:"isError"`
		Meta              map[string]any `json:"_meta"`
	}
	b, _ := json.Marshal(app["result"])
	json.Unmarshal(b, &r)
	if r.Meta == nil {
		r.Meta = map[string]any{}
	}
	ui, _ := r.Meta["ui"].(map[string]any)
	r.Meta["ui"] = merged(ui, map[string]any{"resourceUri": app["resourceUri"]})
	m["_meta"] = r.Meta
	if r.StructuredContent != nil {
		m["structuredContent"] = r.StructuredContent
	}
	if r.IsError != nil {
		m["isError"] = *r.IsError
	}
}

func merged(a, b map[string]any) map[string]any {
	out := maps.Clone(a)
	if out == nil {
		out = map[string]any{}
	}
	maps.Copy(out, b)
	return out
}

// subagentOf is the subagent an event is attributed to, "" for the thread's own.
func subagentOf(e events.Event) string {
	if v := reflect.ValueOf(e).Elem().FieldByName("SubagentRunID"); v.IsValid() && v.Kind() == reflect.String {
		return v.String()
	}
	return ""
}
