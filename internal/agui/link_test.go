package agui

import (
	"encoding/json"
	"testing"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
)

func TestAppName(t *testing.T) {
	tr := New("s")
	tr.AppTools("web", []string{"list", "browser_time"})
	for name, want := range map[string]string{
		"mcp__web__browser_time":    "browser_time",
		"web__list":                 "list",
		"web/list":                  "list",
		"mcp__webhooks__list":       "",              // another server whose name starts with ours
		"mcp__myweb__list":          "",              // another server whose name ends with ours
		"Open web list":             "",              // no separator before the tool
		"list":                      "",              // the harness's own tool of the same name
		"mcp__web__browser_times":   "browser_times", // a tool on our server the page doesn't offer now (a replayed update_artifact)
		"mcp__web__update_artifact": "update_artifact",
		"mcp__other__web_x":         "", // another server's tool containing our name
		"web_search":                "", // a harness's own tool starting with our name
		"mcp__web__":                "",
	} {
		if got := tr.appName(name); got != want {
			t.Errorf("appName(%q) = %q, want %q", name, got, want)
		}
	}
}

// report is the agent's ACP tool_call for an app tool call.
func report(id, name, args string) acp.SessionNotification {
	return acp.SessionNotification{SessionId: "s", Update: acp.SessionUpdate{ToolCall: &acp.SessionUpdateToolCall{
		ToolCallId: acp.ToolCallId(id), Name: &name, Title: name, Status: acp.ToolCallStatusPending, RawInput: json.RawMessage(args)}}}
}

// withMcpMeta adds the _meta.mcp {server, tool} a harness once put on its reports (no ACP field).
func withMcpMeta(n acp.SessionNotification) acp.SessionNotification {
	n.Update.ToolCall.Meta = acp.Meta{"mcp": json.RawMessage(`{"server":"web","tool":"browser_time"}`)}
	return n
}

func starts(es []events.Event) (n int) {
	for _, e := range es {
		if e.Type() == events.EventTypeToolCallStart {
			n++
		}
	}
	return n
}

// The agent's report and the app's MCP call of one app tool call are one AG-UI tool call, the
// agent's, whichever comes first; the agent's later updates of it send no result (the client's
// tool message is its result).
func TestAppToolCallLink(t *testing.T) {
	run := func(tr *Translator, id string, msgs ...types.Message) []events.Event {
		es, _ := tr.Start(types.RunAgentInput{ThreadID: "s", RunID: id, Messages: msgs})
		return es
	}
	answer := types.Message{ID: "m", Role: types.RoleTool, ToolCallID: "toolu_1", Content: "ok"}
	done := acp.SessionNotification{SessionId: "s", Update: acp.SessionUpdate{ToolCallUpdate: &acp.SessionToolCallUpdate{
		ToolCallId: "toolu_1", Status: acp.PatchSet(acp.ToolCallStatusCompleted)}}}

	t.Run("report first", func(t *testing.T) {
		tr := New("s")
		tr.AppTools("web", []string{"browser_time"})
		es := run(tr, "r1")
		es = append(es, tr.Update(report("toolu_1", "mcp__web__browser_time", `{}`))...)
		id, more := tr.AppToolCall("browser_time", json.RawMessage(`{}`), "")
		es = append(es, more...)
		if id != "toolu_1" || starts(es) != 1 {
			t.Fatalf("id %q, %d starts: want the agent's id, one start", id, starts(es))
		}
		es, answers := tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "r2", Messages: []types.Message{answer}})
		es = append(es, tr.Update(done)...)
		if answers["toolu_1"].Tool == nil {
			t.Fatal("the client's tool message did not answer the call")
		}
		for _, e := range es {
			if e.Type() == events.EventTypeToolCallResult || e.Type() == events.EventTypeToolCallStart {
				t.Errorf("the agent's update of a linked call sent %s", e.Type())
			}
		}
	})

	t.Run("app call first, report while it is open", func(t *testing.T) {
		tr := New("s")
		tr.AppTools("web", []string{"browser_time"})
		es := run(tr, "r1")
		id, more := tr.AppToolCall("browser_time", json.RawMessage(`{}`), "")
		es = append(es, more...)
		es = append(es, tr.Update(report("toolu_1", "mcp__web__browser_time", `{}`))...) // held: the run is paused
		answer := answer
		answer.ToolCallID = id
		next, answers := tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "r2", Messages: []types.Message{answer}})
		es = append(append(es, next...), tr.Update(done)...)
		if answers[id].Tool == nil || starts(es) != 1 {
			t.Fatalf("answered %v, %d starts: want the call answered, one start", answers[id].Tool != nil, starts(es))
		}
		for _, e := range next {
			if e.Type() == events.EventTypeToolCallResult {
				t.Errorf("the agent's update of a linked call sent %s", e.Type())
			}
		}
	})

	t.Run("other arguments: two calls, the report not shown before its result", func(t *testing.T) {
		tr := New("s")
		tr.AppTools("web", []string{"browser_time"})
		es := run(tr, "r1")
		es = append(es, tr.Update(report("toolu_1", "mcp__web__browser_time", `{"tz":"UTC"}`))...)
		id, more := tr.AppToolCall("browser_time", json.RawMessage(`{}`), "")
		if es = append(es, more...); id == "toolu_1" || starts(es) != 1 {
			t.Fatalf("id %q, %d starts: want its own id, one start", id, starts(es))
		}
	})

	t.Run("the agent names the call: its id picks the report, not the arguments", func(t *testing.T) {
		tr := New("s")
		tr.AppTools("web", []string{"browser_time"})
		es := run(tr, "r1")
		es = append(es, tr.Update(report("toolu_1", "mcp__web__browser_time", `{}`))...)
		es = append(es, tr.Update(report("toolu_2", "mcp__web__browser_time", `{}`))...)
		id, more := tr.AppToolCall("browser_time", json.RawMessage(`{}`), "toolu_2")
		if es = append(es, more...); id != "toolu_2" || starts(es) != 1 {
			t.Fatalf("id %q, %d starts: want toolu_2, its start only (toolu_1's MCP call has not come)", id, starts(es))
		}
	})

	t.Run("the agent names the call before its report", func(t *testing.T) {
		tr := New("s")
		tr.AppTools("web", []string{"browser_time"})
		es := run(tr, "r1")
		id, more := tr.AppToolCall("browser_time", json.RawMessage(`{"tz":"UTC"}`), "toolu_1")
		es = append(es, more...)
		es = append(es, tr.Update(report("toolu_1", "mcp__web__browser_time", `{}`))...) // its arguments not yet filled in
		answer := answer
		answer.ToolCallID = id
		next, _ := tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "r2", Messages: []types.Message{answer}})
		if es = append(es, next...); id != "toolu_1" || starts(es) != 1 {
			t.Fatalf("id %q, %d starts: want toolu_1, one start", id, starts(es))
		}
	})

	t.Run("the agent names the call, its report was shown under another name: two calls, two ids", func(t *testing.T) {
		tr := New("s")
		tr.AppTools("web", []string{"browser_time"})
		es := run(tr, "r1")
		es = append(es, tr.Update(report("toolu_1", "time", `{}`))...) // no origin, a name of another shape
		id, more := tr.AppToolCall("browser_time", json.RawMessage(`{}`), "toolu_1")
		if es = append(es, more...); id == "toolu_1" || starts(es) != 2 {
			t.Fatalf("id %q, %d starts: want its own id, two starts", id, starts(es))
		}
	})

	t.Run("the agent names the call, its report comes after under another name: one call", func(t *testing.T) {
		tr := New("s")
		tr.AppTools("web", []string{"browser_time"})
		es := run(tr, "r1")
		id, more := tr.AppToolCall("browser_time", json.RawMessage(`{}`), "toolu_1")
		es = append(es, more...)
		answer := answer
		answer.ToolCallID = id
		es = append(es, tr.Update(report("toolu_1", "time", `{}`))...)
		next, _ := tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "r2", Messages: []types.Message{answer}})
		if es = append(es, next...); starts(es) != 1 {
			t.Fatalf("%d starts: want one", starts(es))
		}
	})

	t.Run("a report held while the run is paused, its call not shown yet: one start", func(t *testing.T) {
		tr := New("s")
		tr.AppTools("web", []string{"browser_time"})
		es := run(tr, "r1")
		first, more := tr.AppToolCall("browser_time", json.RawMessage(`{}`), "toolu_1") // pauses the run
		es = append(es, more...)
		es = append(es, tr.Update(report("toolu_2", "mcp__web__browser_time", `{"n":2}`))...) // held
		_, more = tr.AppToolCall("browser_time", json.RawMessage(`{"n":2}`), "toolu_2")       // not shown: no run
		es = append(es, more...)
		answer := answer
		answer.ToolCallID = first
		next, _ := tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "r2", Messages: []types.Message{answer}})
		es = append(es, next...)
		n := 0
		for _, e := range es {
			if s, ok := e.(*events.ToolCallStartEvent); ok && s.ToolCallID == "toolu_2" {
				n++
			}
		}
		if n != 1 {
			t.Fatalf("toolu_2 started %d times, want once", n)
		}
	})
}

// A report is an app call by its name; a _meta key naming an MCP server and tool is no ACP field and
// is passed over. (An app call's report without its MCP call shows with its result: a loaded history.)
func TestAppOf(t *testing.T) {
	tr := New("s")
	tr.AppTools("web", []string{"browser_time"})
	run := func(n acp.SessionNotification) string {
		tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "r"})
		done := acp.SessionNotification{SessionId: "s", Update: acp.SessionUpdate{ToolCallUpdate: &acp.SessionToolCallUpdate{
			ToolCallId: n.Update.ToolCall.ToolCallId, Status: acp.PatchSet(acp.ToolCallStatusCompleted)}}}
		for _, e := range append(tr.Update(n), tr.Update(done)...) {
			if s, ok := e.(*events.ToolCallStartEvent); ok {
				return s.ToolCallName
			}
		}
		return ""
	}
	for _, c := range []struct {
		n    acp.SessionNotification
		want string
	}{
		{report("c", "mcp__web__browser_time", `{}`), "browser_time"}, // its name
		{withMcpMeta(report("d", "time_tool", `{}`)), "time_tool"},    // _meta.mcp: not ACP's
	} {
		if got := run(c.n); got != c.want {
			t.Errorf("%s: start named %q, want %q", c.n.Update.ToolCall.ToolCallId, got, c.want)
		}
	}
}

// A served tool's call replayed from history (no live MCP call) shows its tool's UI, with the text
// the agent recorded; a tool without a UI shows none.
func TestReplayedMcpApp(t *testing.T) {
	tr := New("s")
	tr.ServedTools("store", map[string]string{"getStore": "ui://appstore/getStore", "plain": ""})
	tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "r1"})
	apps := map[string]map[string]any{}
	for _, call := range []string{"getStore", "plain"} {
		id := "toolu_" + call
		tr.Update(report(id, "mcp__store__"+call, `{}`))
		text := acp.ToolCallContent{Content: &acp.ToolCallContentContent{Content: acp.TextBlock(`{"id":1}`)}}
		for _, e := range tr.Update(acp.SessionNotification{SessionId: "s", Update: acp.SessionUpdate{ToolCallUpdate: &acp.SessionToolCallUpdate{
			ToolCallId: acp.ToolCallId(id), Status: acp.PatchSet(acp.ToolCallStatusCompleted), Content: acp.PatchSet([]acp.ToolCallContent{text})}}}) {
			if a, ok := e.(*events.ActivitySnapshotEvent); ok && a.ActivityType == "mcp-apps" {
				apps[call] = a.Content.(map[string]any)
			}
		}
	}
	got, _ := json.Marshal(apps)
	if want := `{"getStore":{"resourceUri":"ui://appstore/getStore","result":{"content":[{"text":"{\"id\":1}","type":"text"}]},"serverId":"store","toolCallId":"toolu_getStore"}}`; string(got) != want {
		t.Errorf("replayed apps:\n got %s\nwant %s", got, want)
	}
}
