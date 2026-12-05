package agui

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

var update = flag.Bool("update", false, "rewrite the golden files")

// Recordings of real harness sessions (both sides).
const traffic = "../../traffic"

// appServer is the app tools' MCP server in the recordings (harness-ui's -app-tools); any other
// ACP MCP server is a session's own, served by the bridge (harness-ui's -mcp-serve).
const appServer = "web"

// TestGolden feeds each recording's ACP side to the translator, with the run ids the browser
// sent, and compares the AG-UI events with testdata/<scenario>.jsonl. The scenarios are the
// golden files: to add one, create an empty testdata/<scenario>.jsonl and run go test -update.
func TestGolden(t *testing.T) {
	goldens, _ := filepath.Glob("testdata/*.jsonl")
	for _, path := range goldens {
		name := strings.TrimSuffix(filepath.Base(path), ".jsonl")
		t.Run(name, func(t *testing.T) {
			evs := translate(t, filepath.Join(traffic, name))
			got := jsonl(t, evs)
			if *update {
				if err := os.WriteFile(path, got, 0o644); err != nil {
					t.Fatal(err)
				}
			}
			want, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, want) {
				t.Errorf("differs from %s (go test -update to rewrite):\n%s", path, got)
			}
			// The transcript a client would restore from these events.
			msgs, _ := json.MarshalIndent(Messages(evs), "", " ")
			mpath := filepath.Join("testdata", name+".messages.json")
			if *update {
				os.WriteFile(mpath, msgs, 0o644)
			}
			if want, _ := os.ReadFile(mpath); !bytes.Equal(msgs, want) {
				t.Errorf("messages differ from %s:\n%s", mpath, msgs)
			}
		})
	}
}

func translate(t *testing.T, dir string) []events.Event {
	type line struct {
		Dir string `json:"dir"`
		Msg struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
			Result json.RawMessage `json:"result"`
			Error  json.RawMessage `json:"error"`
		} `json:"msg"`
		// agui.jsonl
		Path, Body string
	}
	read := func(file string) []line {
		b, err := os.ReadFile(filepath.Join(dir, file))
		if err != nil {
			t.Fatal(err)
		}
		var out []line
		for _, s := range strings.Split(strings.TrimSpace(string(b)), "\n") {
			if s == "" {
				continue
			}
			var l line
			if err := json.Unmarshal([]byte(s), &l); err != nil {
				t.Fatal(err)
			}
			out = append(out, l)
		}
		return out
	}

	var out []events.Event
	var answers map[string]Answer
	// The runs the browser started, in order.
	var runs []types.RunAgentInput
	var appTools []string // the app's tools any request brought (the agent package offers them)
	for _, l := range read("agui.jsonl") {
		var brought struct{ Tools []types.Tool }
		if l.Dir == "req" && json.Unmarshal([]byte(l.Body), &brought) == nil {
			for _, tool := range brought.Tools {
				if !slices.Contains(appTools, tool.Name) {
					appTools = append(appTools, tool.Name)
				}
			}
		}
		if l.Dir == "req" && (l.Path == "/agent" || strings.HasSuffix(l.Path, "/runs")) {
			var in types.RunAgentInput
			if err := json.Unmarshal([]byte(l.Body), &in); err != nil {
				t.Fatal(err)
			}
			runs = append(runs, in)
		}
	}
	// One translator per ACP session, as the bridge has; each message goes to its session's.
	trs := map[string]*Translator{}
	parents := map[string]string{} // a child session's work is its parent's thread's, as the bridge routes it
	of := func(sid string) *Translator {
		for parents[sid] != "" {
			sid = parents[sid]
		}
		if trs[sid] == nil {
			trs[sid] = New(acp.SessionId(sid))
		}
		return trs[sid]
	}
	start := func(sid string) {
		var evs []events.Event
		evs, answers = of(sid).Start(runs[0])
		runs = runs[1:]
		out = append(out, evs...)
	}

	type ask struct{ sid, iid string } // an agent request surfaced as an interrupt or app tool call
	asked := map[string]ask{}          // by ACP request id
	sessions := map[string][]string{}  // session/new request id -> the app tools server ids it declared
	servers := map[string]string{}     // app tools server id -> session
	names := map[string]string{}       // app tools server id -> its name
	type mcpCall struct {              // the agent's MCP request to a served server
		server, method, tool, toolCallID string // server: its id
		args                             json.RawMessage
	}
	served := map[string]mcpCall{}         // by ACP request id
	tools := map[string][]string{}         // served server id -> its tools, as it listed them
	uris := map[string]map[string]string{} // served server id -> tool -> its UI (_meta.ui.resourceUri)
	// A served server's tools, for its session's translator once both are known (the agent may
	// list them before it answers session/new); the agent package tells it when the session opens.
	servedTools := func(srv string) {
		if sid := servers[srv]; sid != "" && tools[srv] != nil {
			uis := map[string]string{}
			for _, n := range tools[srv] {
				uis[n] = uris[srv][n]
			}
			of(sid).ServedTools(names[srv], uis)
		}
	}
	// The page's instructions a session has in its system prompt (its last text block), by session,
	// or by session/new request id until the agent answers: a run's context repeats them, and the
	// agent package leaves them out of the prompt.
	instructed := map[string]string{}
	loads := map[string]string{}   // session/load request id -> session
	prompts := map[string]string{} // session/prompt request id -> session
	type steer struct {
		sid    string
		prompt []acp.ContentBlock
	}
	steers := map[string]steer{}   // _session/steering request id -> its session and message
	configs := map[string]string{} // session/set_config_option request id -> session
	for _, l := range read("acp.jsonl") {
		id := string(l.Msg.ID)
		var p struct { // the session (and app tools servers) a request names
			SessionId    string
			McpServers   []struct{ ServerId, Name string }
			ServerId     string
			SystemPrompt *acp.SystemPrompt
		}
		json.Unmarshal(l.Msg.Params, &p)
		switch {
		case l.Dir == "c2a" && l.Msg.Method == "session/new":
			instructed[id] = instructions(p.SystemPrompt)
			sessions[id] = []string{}
			for _, srv := range p.McpServers {
				sessions[id] = append(sessions[id], srv.ServerId)
				names[srv.ServerId] = srv.Name
			}
		case l.Dir == "a2c" && l.Msg.Method == "" && sessions[id] != nil:
			var r acp.NewSessionResponse
			json.Unmarshal(l.Msg.Result, &r)
			instructed[string(r.SessionId)] = instructed[id]
			for _, srv := range sessions[id] {
				servers[srv] = string(r.SessionId)
				if names[srv] == appServer {
					of(string(r.SessionId)).AppTools(names[srv], appTools)
				}
				servedTools(srv)
			}
			delete(sessions, id)
			out = append(out, of(string(r.SessionId)).Configure(r.ConfigOptions)...)
		case l.Dir == "c2a" && l.Msg.Method == "session/load": // history replays as a run (as agent does)
			instructed[p.SessionId] = instructions(p.SystemPrompt)
			for _, srv := range p.McpServers {
				servers[srv.ServerId], names[srv.ServerId] = p.SessionId, srv.Name
				if srv.Name == appServer {
					of(p.SessionId).AppTools(srv.Name, appTools)
				}
				servedTools(srv.ServerId)
			}
			evs, _ := of(p.SessionId).Start(types.RunAgentInput{ThreadID: p.SessionId, RunID: "history"})
			out = append(out, evs...)
			loads[id] = p.SessionId
		case l.Dir == "a2c" && l.Msg.Method == "" && loads[id] != "":
			var r acp.LoadSessionResponse
			json.Unmarshal(l.Msg.Result, &r)
			tr := of(loads[id])
			out = append(out, tr.Configure(r.ConfigOptions)...)
			out = append(out, tr.Finish(acp.PromptResponse{StopReason: acp.StopReasonEndTurn})...)
			delete(loads, id)
		case l.Dir == "c2a" && l.Msg.Method == "session/prompt":
			var sent struct{ Prompt json.RawMessage }
			json.Unmarshal(l.Msg.Params, &sent)
			// Older recordings predate the bridge marking its own blocks for the model (annotations: input.go
			// forModel, TestForModel): both sides compared without them.
			var recorded []acp.ContentBlock
			json.Unmarshal(sent.Prompt, &recorded)
			if g, w := canonicalJSON(t, unannotated(Prompt(without(runs[0], instructed[p.SessionId])).Prompt)), canonicalJSON(t, unannotated(recorded)); g != w {
				t.Errorf("prompt: got %.300s, recorded %.300s", g, w)
			}
			start(p.SessionId)
			prompts[id] = p.SessionId
		case l.Dir == "c2a" && l.Msg.Method == "session/set_config_option":
			configs[id] = p.SessionId
		case l.Dir == "a2c" && l.Msg.Method == "" && configs[id] != "": // as agent does: refused, it keeps its options
			var r acp.SetSessionConfigOptionResponse
			if len(l.Msg.Error) == 0 && json.Unmarshal(l.Msg.Result, &r) == nil {
				out = append(out, of(configs[id]).Configure(r.ConfigOptions)...)
			}
			delete(configs, id)
		case l.Dir == "c2a" && l.Msg.Method == "_session/steering":
			var r struct{ Prompt []acp.ContentBlock }
			json.Unmarshal(l.Msg.Params, &r)
			steers[id] = steer{p.SessionId, r.Prompt}
		case l.Dir == "a2c" && l.Msg.Method == "" && steers[id].sid != "":
			var r struct{ Outcome string }
			json.Unmarshal(l.Msg.Result, &r)
			if r.Outcome == "injected" { // as agent does
				out = append(out, of(steers[id].sid).Steered(steers[id].prompt)...)
			}
			delete(steers, id)
		case l.Dir == "a2c" && l.Msg.Method == "session/update":
			var n acp.SessionNotification
			if err := json.Unmarshal(l.Msg.Params, &n); err != nil {
				t.Fatal(err)
			}
			if u := n.Update.SubagentUpdate; u != nil {
				parents[string(u.SessionId)] = string(n.SessionId)
			}
			out = append(out, of(string(n.SessionId)).Update(n)...)
		case l.Dir == "a2c" && l.Msg.Method == "session/request_permission":
			var r acp.RequestPermissionRequest
			if err := json.Unmarshal(l.Msg.Params, &r); err != nil {
				t.Fatal(err)
			}
			iid, evs := of(p.SessionId).Permission(r)
			asked[id], out = ask{p.SessionId, iid}, append(out, evs...)
		case l.Dir == "a2c" && l.Msg.Method == "elicitation/create":
			var r acp.CreateElicitationRequest
			if err := json.Unmarshal(l.Msg.Params, &r); err != nil {
				t.Fatal(err)
			}
			var sid, iid string
			var evs []events.Event
			if r.Url != nil { // as agent does
				sid = string(r.Url.Session.SessionId)
				iid, evs = of(sid).URLElicitation(*r.Url)
			} else {
				sid = string(r.Form.Session.SessionId)
				iid, evs = of(sid).Elicitation(*r.Form)
			}
			asked[id], out = ask{sid, iid}, append(out, evs...)
		case l.Dir == "a2c" && l.Msg.Method == "mcp/message": // the agent's MCP request to the app's tools
			var r struct {
				Method string
				Params struct {
					Name      string
					Arguments json.RawMessage
				}
				Meta struct{ ToolCallId string } `json:"_meta"` // the agent's tool call, when it names it
			}
			json.Unmarshal(l.Msg.Params, &r)
			if names[p.ServerId] != appServer { // a served server's: its tools and calls' results are in its answers
				served[id] = mcpCall{p.ServerId, r.Method, r.Params.Name, r.Meta.ToolCallId, r.Params.Arguments}
			} else if r.Method == "tools/call" { // the rest (discover, list, subscribe) is the MCP SDK's
				sid := servers[p.ServerId]
				iid, evs := of(sid).AppToolCall(r.Params.Name, r.Params.Arguments, r.Meta.ToolCallId)
				asked[id], out = ask{sid, iid}, append(out, evs...)
			}
		case l.Dir == "a2c" && l.Msg.Method == "$/cancel_request": // the agent took a request back
			var r struct{ RequestId json.RawMessage }
			json.Unmarshal(l.Msg.Params, &r)
			if a, ok := asked[string(r.RequestId)]; ok {
				of(a.sid).Withdraw(a.iid)
				delete(asked, string(r.RequestId))
			}
		case l.Dir == "c2a" && l.Msg.Method == "" && served[id].server != "": // as agent does
			c := served[id]
			delete(served, id)
			var answer struct{ Result json.RawMessage } // ACP's mcp/message result: the MCP result
			json.Unmarshal(l.Msg.Result, &answer)
			var r struct{ Tools []*mcp.Tool }
			json.Unmarshal(answer.Result, &r)
			switch {
			case c.method == "tools/list":
				tools[c.server], uris[c.server] = []string{}, map[string]string{}
				for _, tool := range r.Tools {
					tools[c.server] = append(tools[c.server], tool.Name)
					if ui, _ := tool.Meta["ui"].(map[string]any); ui != nil {
						uris[c.server][tool.Name], _ = ui["resourceUri"].(string)
					}
				}
				servedTools(c.server)
			case c.method == "tools/call" && uris[c.server][c.tool] != "" && len(l.Msg.Error) == 0:
				// The upstream's result: what the bridge's MCP server answered the agent, without what
				// the SDK adds for a SEP-2575 client (resultType, the server's own serverInfo).
				var res map[string]any
				json.Unmarshal(answer.Result, &res)
				delete(res, "resultType")
				if meta, _ := res["_meta"].(map[string]any); meta != nil {
					delete(meta, mcp.MetaKeyServerInfo)
					if len(meta) == 0 {
						delete(res, "_meta")
					}
				}
				out = append(out, of(servers[c.server]).McpApp(names[c.server], c.tool, c.toolCallID, c.args, uris[c.server][c.tool], res)...)
			}
		case l.Dir == "c2a" && l.Msg.Method == "" && asked[id] != (ask{}):
			// The browser answered: that is the next run. Our answer must be what was sent.
			q := asked[id]
			if _, ok := answers[q.iid]; !ok {
				if len(runs) == 0 {
					continue // answered by a cancel (Stop), not a run
				}
				start(q.sid)
			}
			a := answers[q.iid]
			var got any = a.Permission
			want := l.Msg.Result
			if a.Elicitation != nil {
				got = a.Elicitation
			}
			if a.Tool != nil { // the client's tool message, as the MCP result's text (the agent package wraps it)
				got, _ = a.Tool.ContentString()
				var r struct {
					Result struct{ Content []struct{ Text string } }
				}
				json.Unmarshal(l.Msg.Result, &r)
				if len(r.Result.Content) == 1 {
					want, _ = json.Marshal(r.Result.Content[0].Text)
				}
			}
			if g, w := canonicalJSON(t, got), canonicalJSON(t, want); g != w {
				t.Errorf("answer to %s: got %s, recorded %s", q.iid, g, w)
			}
			delete(asked, id)
		case l.Dir == "a2c" && l.Msg.Method == "" && prompts[id] != "":
			var r acp.PromptResponse
			json.Unmarshal(l.Msg.Result, &r)
			out = append(out, of(prompts[id]).Finish(r)...)
			delete(prompts, id)
		}
	}

	return out
}

// instructions is the page's instructions in a session's system prompt: its last text block.
func instructions(p *acp.SystemPrompt) string {
	if p == nil || len(p.Content) == 0 || p.Content[len(p.Content)-1].Text == nil {
		return ""
	}
	return p.Content[len(p.Content)-1].Text.Text
}

// without is a run's input without the session's instructions in its context, as the agent
// package sends it.
func without(in types.RunAgentInput, system string) types.RunAgentInput {
	if system == "" {
		return in
	}
	var context []types.Context
	for _, c := range in.Context {
		if c.Value = strings.TrimSpace(strings.Replace(c.Value, system, "", 1)); c.Value != "" {
			context = append(context, c)
		}
	}
	in.Context = context
	return in
}

// jsonl is the events as golden-file lines.
func jsonl(t *testing.T, es []events.Event) []byte {
	var b bytes.Buffer
	for _, e := range es {
		b.Write(canonical(t, e))
		b.WriteByte('\n')
	}
	return b.Bytes()
}

// canonicalJSON is v as JSON with keys sorted.
func canonicalJSON(t *testing.T, v any) string {
	raw, ok := v.(json.RawMessage)
	if !ok {
		var err error
		if raw, err = json.Marshal(v); err != nil {
			t.Fatal(err)
		}
	}
	var m any
	json.Unmarshal(raw, &m)
	b, _ := json.Marshal(m)
	return string(b)
}

// canonical is an event's JSON without its timestamp, keys sorted.
func canonical(t *testing.T, e events.Event) []byte {
	if err := e.Validate(); err != nil {
		t.Errorf("invalid %s: %v", e.Type(), err)
	}
	raw, err := json.Marshal(e)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	json.Unmarshal(raw, &m)
	delete(m, "timestamp")
	b, _ := json.Marshal(m)
	return b
}

// TestConfigChanges: the client sends the configOptions list back with currentValue edited;
// only the changed options are applied.
func TestConfigChanges(t *testing.T) {
	var options []acp.SessionConfigOption
	if err := json.Unmarshal([]byte(`[
		{"type":"select","id":"model","name":"Model","currentValue":"opus","options":[{"value":"opus","name":"Opus"},{"value":"sonnet","name":"Sonnet"}]},
		{"type":"select","id":"effort","name":"Effort","currentValue":"high","options":[{"value":"medium","name":"Medium"},{"value":"high","name":"High"}]}
	]`), &options); err != nil {
		t.Fatal(err)
	}
	tr := New("s1")
	tr.Configure(options)
	tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"}) // the client is shown the options
	tr.Finish(acp.PromptResponse{StopReason: acp.StopReasonEndTurn})
	var in types.RunAgentInput
	json.Unmarshal([]byte(`{"state":{"configOptions":[{"id":"model","currentValue":"opus"},{"id":"effort","currentValue":"medium"}]}}`), &in)
	if got := tr.ConfigChanges(in); len(got) != 1 || got[0] != (ConfigChange{"effort", "medium"}) {
		t.Fatalf("got %v, want [{effort medium}]", got)
	}

	// The agent switches model between runs; the client, not shown that yet, sends the old one.
	options[0].Select.CurrentValue = "sonnet"
	tr.Configure(options)
	if got := tr.ConfigChanges(in); len(got) != 1 || got[0] != (ConfigChange{"effort", "medium"}) {
		t.Fatalf("got %v, want only [{effort medium}] (the model change must not be undone)", got)
	}
}

// BenchmarkTranslate decodes and translates every recording's ACP side, per op: a regression
// check. Most of the time is JSON decoding (the files and acp-go-sdk's types), not translation.
func BenchmarkTranslate(b *testing.B) {
	goldens, _ := filepath.Glob("testdata/*.jsonl")
	t := &testing.T{}
	for b.Loop() {
		for _, path := range goldens {
			translate(t, filepath.Join(traffic, strings.TrimSuffix(filepath.Base(path), ".jsonl")))
		}
	}
}

// TestPermissionOption: the agent's options travel in the interrupt, and the answer may pick one
// (always allow); a plain approval picks by kind (allow once).
func TestPermissionOption(t *testing.T) {
	options := []acp.PermissionOption{
		{OptionId: "allow", Kind: acp.PermissionOptionKindAllowOnce, Name: "Allow"},
		{OptionId: "always", Kind: acp.PermissionOptionKindAllowAlways, Name: "Always Allow"},
		{OptionId: "reject", Kind: acp.PermissionOptionKindRejectOnce, Name: "Reject"},
	}
	for _, c := range []struct {
		payload map[string]any
		want    acp.PermissionOptionId
	}{
		{map[string]any{"approved": true, "optionId": "always"}, "always"},
		{map[string]any{"approved": true}, "allow"},
		{map[string]any{"approved": false}, "reject"},
	} {
		tr := New("s")
		tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"})
		id, out := tr.Permission(acp.RequestPermissionRequest{SessionId: "s", Options: options,
			ToolCall: acp.ToolCallUpdate{ToolCallId: "call"}})
		finished := out[len(out)-1].(*events.RunFinishedEvent)
		if got := finished.Outcome.Interrupts[0].Metadata["acp"]; got == nil {
			t.Fatalf("interrupt has no ACP options: %+v", finished.Outcome.Interrupts[0])
		}
		_, answers := tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r2",
			Resume: []types.ResumeEntry{{InterruptID: id, Status: types.ResumeStatusResolved, Payload: c.payload}}})
		if got := answers[id].Permission.Outcome.Selected.OptionId; got != c.want {
			t.Errorf("payload %v: selected %q, want %q", c.payload, got, c.want)
		}
	}
}

// TestConfigShownBetweenRuns: the agent changes an option between runs (Codex's mode after a plan),
// the client is shown it outside a run (Show), and the user deliberately picks the old value back:
// that is a change to send.
func TestConfigShownBetweenRuns(t *testing.T) {
	option := func(value string) []acp.SessionConfigOption {
		var o []acp.SessionConfigOption
		json.Unmarshal([]byte(`[{"type":"select","id":"mode","name":"Mode","currentValue":"`+value+`","options":[{"value":"plan","name":"Plan"},{"value":"code","name":"Code"}]}]`), &o)
		return o
	}
	tr := New("s")
	tr.Configure(option("plan"))
	tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"}) // shown: plan
	tr.Finish(acp.PromptResponse{StopReason: acp.StopReasonEndTurn})
	tr.Update(acp.SessionNotification{Update: acp.SessionUpdate{ConfigOptionUpdate: &acp.SessionConfigOptionUpdate{ConfigOptions: option("code")}}})
	tr.Show() // the state stream shows code
	var state map[string]any
	raw, _ := json.Marshal(map[string]any{"configOptions": option("plan")}) // the user picks plan again
	json.Unmarshal(raw, &state)
	got := tr.ConfigChanges(types.RunAgentInput{ThreadID: "t", RunID: "r2", State: state})
	if len(got) != 1 || got[0] != (ConfigChange{"mode", "plan"}) {
		t.Fatalf("changes %+v, want mode -> plan", got)
	}
}

// Two steered messages are two user messages, also when held while the run waits for the user,
// and a tool call straight after them opens its own message (claude-31).
func TestSteeredMessages(t *testing.T) {
	for _, held := range []bool{false, true} {
		tr := New("s")
		tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"})
		var id string
		if held {
			id, _ = tr.Permission(acp.RequestPermissionRequest{ToolCall: acp.ToolCallUpdate{ToolCallId: "c"}}) // the run ends on the interrupt
		}
		evs := append(tr.Steered([]acp.ContentBlock{acp.TextBlock("a")}), tr.Steered([]acp.ContentBlock{acp.TextBlock("b")})...)
		if held {
			evs, _ = tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r2",
				Resume: []types.ResumeEntry{{InterruptID: id, Status: types.ResumeStatusCancelled}}})
		}
		evs = append(evs, tr.Update(acp.SessionNotification{Update: acp.SessionUpdate{ToolCall: &acp.SessionUpdateToolCall{ToolCallId: "x", Title: "ls"}}})...)
		at := slices.IndexFunc(evs, func(e events.Event) bool { _, ok := e.(*events.ToolCallStartEvent); return ok })
		if s, ok := evs[at-2].(*events.TextMessageStartEvent); at < 2 || !ok || s.MessageID != "x-message" {
			t.Errorf("held %v: %T before the call, want x-message opened", held, evs[at-2])
		}
		var users []string
		for _, m := range Messages(evs) {
			if m["role"] == "user" {
				users = append(users, m["content"].(string))
			}
		}
		if len(users) != 2 {
			t.Errorf("held %v: user messages %q, want [a b]", held, users)
		}
	}
}

// A background command's call completes at once; its terminal goes on until its exit.
func TestTerminalOutlivesCall(t *testing.T) {
	tr := New("s")
	tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"})
	meta := func(k string, v any) acp.Meta { m := acp.Meta{}; m.Set(k, v); return m }
	tr.Update(acp.SessionNotification{Update: acp.SessionUpdate{ToolCall: &acp.SessionUpdateToolCall{
		ToolCallId: "c", Title: "sleep", Meta: meta("terminal_info", map[string]any{"terminal_id": "c"})}}})
	done := acp.ToolCallStatusCompleted
	tr.Update(acp.SessionNotification{Update: acp.SessionUpdate{ToolCallUpdate: &acp.SessionToolCallUpdate{
		ToolCallId: "c", Status: acp.PatchSet(done)}}})
	update := func(m acp.Meta) []events.Event {
		return tr.Update(acp.SessionNotification{Update: acp.SessionUpdate{ToolCallUpdate: &acp.SessionToolCallUpdate{
			ToolCallId: "c", Meta: acp.PatchSet(m)}}})
	}
	update(meta("terminal_output_delta", map[string]any{"terminal_id": "c", "data": "a\n"}))
	evs := update(meta("terminal_exit", map[string]any{"terminal_id": "c", "exit_code": 0}))
	if len(evs) != 1 {
		t.Fatalf("events %v, want the terminal's activity", evs)
	}
	snap := evs[0].(*events.ActivitySnapshotEvent).Content.(map[string]any)
	if snap["output"] != "a\n" || snap["terminal_exit"] == nil {
		t.Errorf("activity %v", snap)
	}
	if evs := update(meta("terminal_output_delta", map[string]any{"terminal_id": "c", "data": "late"})); len(evs) != 0 {
		t.Errorf("after its exit: %v", evs)
	}
}

// A config change counts only as a value of the option's type: a select's value id, a boolean's bool.
func TestConfigChangeTypes(t *testing.T) {
	var opts []acp.SessionConfigOption
	json.Unmarshal([]byte(`[{"type":"select","id":"mode","name":"Mode","currentValue":"plan","options":[{"value":"plan","name":"Plan"},{"value":"code","name":"Code"}]},
		{"type":"boolean","id":"fast","name":"Fast","currentValue":false}]`), &opts)
	tr := New("s")
	tr.Configure(opts)
	tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"}) // shown
	tr.Finish(acp.PromptResponse{StopReason: acp.StopReasonEndTurn})
	changes := func(mode, fast any) []ConfigChange {
		return tr.ConfigChanges(types.RunAgentInput{State: map[string]any{"configOptions": []any{
			map[string]any{"id": "mode", "currentValue": mode}, map[string]any{"id": "fast", "currentValue": fast}}}})
	}
	if c := changes("code", true); len(c) != 2 || c[0].Value != "code" || c[1].Value != true {
		t.Errorf("changes %v, want mode code and fast true", c)
	}
	if c := changes(true, "true"); len(c) != 0 { // each the other's type
		t.Errorf("changes %v, want none", c)
	}
}

// A quoted part of an answer goes before the message, as a blockquote.
func TestPromptQuote(t *testing.T) {
	p := Prompt(types.RunAgentInput{Messages: []types.Message{{ID: "u", Role: types.RoleUser, Content: "Why?",
		Metadata: types.Metadata{"quote": map[string]any{"text": "line one\nline two", "messageId": "a1"}}}}})
	if len(p.Prompt) != 2 || p.Prompt[0].Text == nil || p.Prompt[0].Text.Text != "> line one\n> line two" || p.Prompt[1].Text.Text != "Why?" {
		got, _ := json.Marshal(p.Prompt)
		t.Errorf("prompt %s", got)
	}
}

// The interactables' state the model doesn't know goes before the message, in assistant-ui's wording.
func TestPromptInteractables(t *testing.T) {
	var meta types.Metadata
	_ = json.Unmarshal([]byte(`{"interactables":[
		{"id":"call_1","name":"artifact","state":{"title":"a <b>"}},
		{"id":"call_2","name":"artifact","state":{"title":"x"},"partial":true}]}`), &meta)
	p := Prompt(types.RunAgentInput{Messages: []types.Message{{ID: "u", Role: types.RoleUser, Content: "Shorter", Metadata: meta}}})
	want := `[Current state of "artifact" (id: "call_1"): {"title":"a <b>"}]` + "\n" +
		`[State of "artifact" (id: "call_2") changed — updated fields: {"title":"x"}; fields not listed are unchanged]` + "\n\n"
	if len(p.Prompt) != 2 || p.Prompt[0].Text == nil || p.Prompt[0].Text.Text != want || p.Prompt[1].Text.Text != "Shorter" {
		got, _ := json.Marshal(p.Prompt)
		t.Errorf("prompt %s", got)
	}
}

// An agent's error ends the run with its message, not the JSON-RPC error's JSON.
func TestFailMessage(t *testing.T) {
	tr := New("s")
	tr.Start(types.RunAgentInput{ThreadID: "s", RunID: "r"})
	out := tr.Fail(&acp.RequestError{Code: -32603, Message: "The run ended without an answer: model_error"})
	e, ok := out[len(out)-1].(*events.RunErrorEvent)
	if !ok || e.Message != "The run ended without an answer: model_error" {
		got, _ := json.Marshal(out)
		t.Errorf("events %s", got)
	}
}

// A call shown before it has any output or result (waiting to be allowed) carries its ACP title in its acp:tool
// activity: TOOL_CALL_START names the tool (ACP's name), which can differ from the title the harness shows (Pi's MCP
// tools, titled by their display name).
func TestWaitingCallTitle(t *testing.T) {
	tr := New("s")
	tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"})
	name := "readinglist_listNotes"
	evs := tr.Update(acp.SessionNotification{Update: acp.SessionUpdate{ToolCall: &acp.SessionUpdateToolCall{ToolCallId: "c", Title: "List notes", Name: &name, Status: acp.ToolCallStatusPending}}})
	var start, title string
	for _, e := range evs {
		switch e := e.(type) {
		case *events.ToolCallStartEvent:
			start = e.ToolCallName
		case *events.ActivitySnapshotEvent:
			raw, _ := json.Marshal(e.Content)
			var v struct{ Title string }
			json.Unmarshal(raw, &v)
			title = v.Title
		}
	}
	if start != name || title != "List notes" {
		t.Fatalf("TOOL_CALL_START %q, activity title %q: want %q and \"List notes\"", start, title, name)
	}
}

// A permission request's own view of an announced call (a title it refines) is shown as the call's: its acp:tool
// activity, which the approval card is titled from, follows it.
func TestPermissionRefinesTitle(t *testing.T) {
	tr := New("s")
	tr.Start(types.RunAgentInput{ThreadID: "t", RunID: "r1"})
	tr.Update(acp.SessionNotification{Update: acp.SessionUpdate{ToolCall: &acp.SessionUpdateToolCall{ToolCallId: "c", Title: "Terminal", Status: acp.ToolCallStatusPending}}})
	title := "Run ls -la"
	_, evs := tr.Permission(acp.RequestPermissionRequest{ToolCall: acp.ToolCallUpdate{ToolCallId: "c", Title: acp.PatchSet(title)}})
	var got string
	for _, e := range evs {
		if a, ok := e.(*events.ActivitySnapshotEvent); ok && a.ActivityType == "acp:tool" {
			raw, _ := json.Marshal(a.Content)
			var v struct{ Title string }
			json.Unmarshal(raw, &v)
			got = v.Title
		}
	}
	if got != title {
		t.Fatalf("activity title %q after the request, want %q", got, title)
	}
}
