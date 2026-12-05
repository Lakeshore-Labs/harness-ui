package agent_test

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/server"
)

const traffic = "../traffic"

// TestReplay runs every recorded scenario end to end, without a model: the recording's harness
// side (traffic/replay-agent.mjs) on this Agent's ACP stream, its browser side
// (traffic/replay-check.mjs) against the HTTP edge, and the AG-UI events checked against the
// reviewed golden file. The harness side must also get everything the recording expects.
func TestReplay(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("needs node")
	}
	goldens, _ := filepath.Glob("../internal/agui/testdata/*.jsonl")
	for _, golden := range goldens {
		name := strings.TrimSuffix(filepath.Base(golden), ".jsonl")
		t.Run(name, func(t *testing.T) {
			if name == "claude-41-subagent-reuse" || name == "pi-11-background-subagent" {
				t.Skip("order-dependent end to end: the child's reply comes just after the turn's response (GO_SPEC.md, ACP client); its golden test is the check")
			}
			if name == "claude-11-websearch" {
				t.Skip("order-dependent end to end (GO_SPEC.md, ACP client); its golden test is the check")
			}
			if name == "claude-40-subagent-stop" {
				t.Skip("the page left its only run at Stop and never rejoined: nothing of the run to compare; its golden test is the check")
			}
			replay(t, filepath.Join(traffic, name), true, func(url string) *exec.Cmd {
				return exec.Command("node", filepath.Join(traffic, "replay-check.mjs"), filepath.Join(traffic, name), url, golden)
			})
		})
	}
}

// TestSignIn signs each recorded harness in through the bridge as its recording did
// (traffic/*-sign-in: traffic/sign-in-check.mjs): refused until signed in, then authenticate with
// what it asks (links, forms) answered in the page.
func TestSignIn(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("needs node")
	}
	dirs, _ := filepath.Glob(filepath.Join(traffic, "*-sign-in"))
	for _, dir := range dirs {
		t.Run(filepath.Base(dir), func(t *testing.T) {
			replay(t, dir, true, func(url string) *exec.Cmd {
				return exec.Command("node", filepath.Join(traffic, "sign-in-check.mjs"), dir, url)
			})
		})
	}
}

// TestClientReplay runs our client (packages/agent-react, react-ag-ui) against the live bridge on
// each recording's harness side, doing what the recording's page did (client-check.mjs).
func TestClientReplay(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("needs node")
	}
	var names []string // every recording
	goldens, _ := filepath.Glob("../internal/agui/testdata/*.jsonl")
	for _, golden := range goldens {
		names = append(names, strings.TrimSuffix(filepath.Base(golden), ".jsonl"))
	}
	skip := map[string]string{
		"claude-19-dojo":            "a plain AG-UI client's (POST /agent), not ours: TestReplay checks it",
		"claude-20-plain-stop":      "a plain AG-UI client's (POST /agent), not ours: TestReplay checks it",
		"claude-11-websearch":       "order-dependent end to end (GO_SPEC.md, ACP client), as in TestReplay",
		"claude-41-subagent-reuse":  "order-dependent end to end: the child's reply comes just after the turn's response (GO_SPEC.md, ACP client)",
		"pi-11-background-subagent": "order-dependent end to end: the background child's work comes just after the turn's response (GO_SPEC.md, ACP client)",
		"pi-06-mcp-app":             "recorded on the dev server, whose StrictMode doubled the page's requests, and its MCP app views need a page that renders them: to be recorded again",
	}
	type variant struct{ name, mode string }
	runs := []variant{}
	for _, name := range names {
		runs = append(runs, variant{name, ""})
	}
	// The page's connection to a run breaks mid-answer: the client rejoins the run (GET
	// /threads/{id}/stream). The page reloads while the turn waits on a page tool: it has no run to
	// rejoin and runs nothing.
	runs = append(runs, variant{"claude-01-basic", "drop-error"}, variant{"claude-01-basic", "drop-end"}, variant{"claude-18-app-tool", "reload-mid-turn"})
	for _, r := range runs {
		label := r.name
		if r.mode != "" {
			label += " (" + r.mode + ")"
		}
		if os.Getenv("SCENARIO") != "" && os.Getenv("SCENARIO") != r.name {
			continue
		}
		t.Run(label, func(t *testing.T) {
			if why := skip[r.name]; why != "" {
				t.Skip(why)
			}
			// A page reopened while the turn waits on its tool sends no result, so the recording
			// is not played to its end.
			replay(t, filepath.Join(traffic, r.name), r.mode != "reload-mid-turn", func(url string) *exec.Cmd {
				c := exec.Command("node", "test/client-check.mjs", filepath.Join("..", "..", "traffic", r.name), url)
				c.Dir = "../packages/agent-react"
				c.Env = append(os.Environ(), "MODE="+r.mode)
				return c
			})
		})
	}
}

// verdict is a check's: replay-check prints PASS or FAIL; client-check a JSON line {ok, ...}.
// Without one, the check failed.
func verdict(out []byte) bool {
	for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		var v struct{ Ok *bool }
		if json.Unmarshal([]byte(l), &v) == nil && v.Ok != nil {
			return *v.Ok
		}
		if strings.HasPrefix(l, "PASS") {
			return true
		}
	}
	return false // no verdict: the check did not finish
}

func replay(t *testing.T, dir string, whole bool, check func(url string) *exec.Cmd) {
	harness := exec.Command("node", filepath.Join(traffic, "replay-agent.mjs"), filepath.Join(dir, "acp.jsonl"))
	stdin, _ := harness.StdinPipe()
	stdout, _ := harness.StdoutPipe()
	stderr, _ := harness.StderrPipe()
	if err := harness.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { // the harness side says "done" once it got all the recording expects
		sc := bufio.NewScanner(stderr)
		for sc.Scan() {
			if sc.Text() == "done" {
				close(done)
			} else {
				t.Log("harness side:", sc.Text())
			}
		}
	}()
	defer func() { stdin.Close(); harness.Wait() }()

	a, err := agent.New(context.Background(), struct {
		io.Reader
		io.Writer
	}{stdout, stdin}, agent.Options{Cwd: t.TempDir(), AppTools: &mcp.Implementation{Name: "web", Version: "test"}, Open: opener(servers(t, dir)),
		// A stand-in for a harness's terminal sign-in (TestSignIn): it asks for a code, then signs in.
		TerminalLogin: func(ctx context.Context, _ acp.AuthMethodTerminalInline) *exec.Cmd {
			return exec.CommandContext(ctx, "sh", "-c", `echo "Paste code here > "; read code; echo "got $code"; echo Login successful`)
		}})
	if err != nil {
		t.Fatal(err)
	}
	resolve := func(*http.Request) (*agent.Agent, error) { return a, nil }
	mux := http.NewServeMux() // as the CLI mounts them, relative to /agent: the recordings' paths
	mux.Handle("/", server.Handler(resolve, server.Threads{}))
	mux.Handle("POST /agent", server.AGUI(resolve))
	srv := httptest.NewServer(mux)
	defer srv.Close()

	out, err := check(srv.URL).CombinedOutput()
	if err != nil || !verdict(out) {
		t.Fatalf("%s", out)
	}
	if !whole {
		return
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second): // e.g. a cancel after the client left: it follows at once
		t.Fatal("the harness side stalled: the bridge did not send what the recording expects")
	}
}

// servers are the recording's own MCP servers (every ACP MCP server but the app tools' "web"), as
// their answers to the agent show them: their tools, and each call's result in turn. Nil if none.
func servers(t *testing.T, dir string) func(context.Context, string) (map[string]*mcp.ClientSession, error) {
	b, err := os.ReadFile(filepath.Join(dir, "acp.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	type call struct{ server, method, tool string }
	names := map[string]string{} // ACP server id -> name
	calls := map[string]call{}   // the agent's mcp/message request id -> what it asked
	srvs := map[string]*mcp.Server{}
	results := map[string][]*mcp.CallToolResult{} // server and tool -> results, in turn
	var mu sync.Mutex
	for _, line := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		var l struct {
			Dir string
			Msg struct {
				ID     json.RawMessage
				Method string
				Params struct {
					McpServers []struct{ ServerId, Name string }
					ServerId   string
					Method     string
					Params     struct{ Name string }
				}
				Result struct{ Result json.RawMessage } // ACP's mcp/message result: the MCP result
			}
		}
		json.Unmarshal([]byte(line), &l)
		m, id := l.Msg, string(l.Msg.ID)
		switch {
		case l.Dir == "c2a" && (m.Method == "session/new" || m.Method == "session/load"):
			for _, s := range m.Params.McpServers {
				if s.Name != "web" {
					names[s.ServerId] = s.Name
				}
			}
		case l.Dir == "a2c" && m.Method == "mcp/message" && names[m.Params.ServerId] != "":
			calls[id] = call{names[m.Params.ServerId], m.Params.Method, m.Params.Params.Name}
		case l.Dir == "c2a" && m.Method == "" && calls[id].server != "":
			c := calls[id]
			delete(calls, id)
			// What the bridge's MCP server answered, without what the SDK adds for a SEP-2575 agent.
			var raw map[string]any
			json.Unmarshal(m.Result.Result, &raw)
			delete(raw, "resultType")
			if meta, _ := raw["_meta"].(map[string]any); meta != nil {
				delete(meta, mcp.MetaKeyServerInfo)
			}
			res, _ := json.Marshal(raw)
			switch {
			case c.method == "tools/list" && srvs[c.server] == nil:
				var r struct{ Tools []*mcp.Tool }
				json.Unmarshal(res, &r)
				srv := mcp.NewServer(&mcp.Implementation{Name: c.server}, nil)
				for _, tool := range r.Tools {
					key := c.server + " " + tool.Name
					srv.AddTool(tool, func(context.Context, *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
						mu.Lock()
						defer mu.Unlock()
						if len(results[key]) == 0 {
							return nil, fmt.Errorf("the recording has no more results of %s", key)
						}
						r := results[key][0]
						results[key] = results[key][1:]
						return r, nil
					})
				}
				srvs[c.server] = srv
			case c.method == "tools/call":
				var r mcp.CallToolResult
				json.Unmarshal(res, &r)
				results[c.server+" "+c.tool] = append(results[c.server+" "+c.tool], &r)
			}
		}
	}
	// Its apps' HTML, as the page read it through the bridge (POST /threads/{id}/mcp-apps
	// mcp-apps/read-resource: server/mcpapps.go gives {html, meta} from the resource's contents).
	if b, err := os.ReadFile(filepath.Join(dir, "agui.jsonl")); err == nil {
		reads := map[float64]struct{ server, uri string }{}
		for _, line := range strings.Split(strings.TrimSpace(string(b)), "\n") {
			var r struct {
				ID          float64
				Dir, Path   string
				Body, Frame string
			}
			json.Unmarshal([]byte(line), &r)
			switch {
			case r.Dir == "req" && strings.HasSuffix(r.Path, "/mcp-apps"):
				var in struct {
					Method string
					Params struct{ ServerID, URI string }
				}
				if json.Unmarshal([]byte(r.Body), &in) == nil && in.Method == "mcp-apps/read-resource" {
					reads[r.ID] = struct{ server, uri string }{in.Params.ServerID, in.Params.URI}
				}
			case r.Dir == "res" && reads[r.ID].uri != "":
				q := reads[r.ID]
				delete(reads, r.ID)
				var app struct {
					HTML string
					Meta map[string]any
				}
				if json.Unmarshal([]byte(r.Frame), &app) != nil || srvs[q.server] == nil {
					continue
				}
				contents := &mcp.ResourceContents{URI: q.uri, MIMEType: "text/html;profile=mcp-app", Text: app.HTML}
				if app.Meta != nil {
					contents.Meta = mcp.Meta{"ui": app.Meta}
				}
				srvs[q.server].AddResource(&mcp.Resource{URI: q.uri, Name: q.uri, MIMEType: contents.MIMEType},
					func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
						return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{contents}}, nil
					})
			}
		}
	}
	if len(srvs) == 0 {
		return nil
	}
	return func(ctx context.Context, _ string) (map[string]*mcp.ClientSession, error) {
		out := map[string]*mcp.ClientSession{}
		for name, srv := range srvs {
			ct, st := mcp.NewInMemoryTransports()
			if _, err := srv.Connect(ctx, st, nil); err != nil {
				return nil, err
			}
			// The protocol before SEP-2575, as the recorded server spoke it: its results come back as
			// it gave them, not annotated (resultType, serverInfo).
			cs, err := mcp.NewClient(&mcp.Implementation{Name: "bridge"}, nil).Connect(ctx, ct, &mcp.ClientSessionOptions{ProtocolVersion: "2025-11-25"})
			if err != nil {
				return nil, err
			}
			out[name] = cs
		}
		return out, nil
	}
}

// opener is Options.Open that gives each session the servers servers makes.
func opener(servers func(context.Context, string) (map[string]*mcp.ClientSession, error)) func(context.Context, string) (agent.Session, error) {
	if servers == nil {
		return nil
	}
	return func(ctx context.Context, id string) (agent.Session, error) {
		m, err := servers(ctx, id)
		return agent.Session{Servers: m}, err
	}
}
