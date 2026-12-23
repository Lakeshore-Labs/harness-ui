package server_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	acp "github.com/coder/acp-go-sdk"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/server"
)

// unsendableAgent's turns, by the prompt's text: "bad" reports a tool call with no name, which
// AG-UI's writer refuses, and goes on until cancelled; "wait" does so only once let; "fail" fails
// with no message, a RUN_ERROR the writer refuses; another ends at once.
type unsendableAgent struct {
	acp.Agent // the rest: not called
	conn      *acp.AgentSideConnection
	let       chan struct{}
	reported  chan struct{} // gets a value once the call is reported
	cancelled chan struct{} // gets a value per session/cancel
}

func (*unsendableAgent) Initialize(context.Context, acp.InitializeRequest) (acp.InitializeResponse, error) {
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber}, nil
}

func (*unsendableAgent) NewSession(context.Context, acp.NewSessionRequest) (acp.NewSessionResponse, error) {
	return acp.NewSessionResponse{SessionId: "s1"}, nil
}

func (f *unsendableAgent) Cancel(context.Context, acp.CancelNotification) error {
	f.cancelled <- struct{}{}
	return nil
}

func (f *unsendableAgent) Prompt(ctx context.Context, r acp.PromptRequest) (acp.PromptResponse, error) {
	switch r.Prompt[0].Text.Text {
	case "wait":
		<-f.let
		fallthrough
	case "bad":
		f.conn.SessionUpdate(context.WithoutCancel(ctx), acp.SessionNotification{SessionId: "s1", Update: acp.SessionUpdate{
			ToolCall: &acp.SessionUpdateToolCall{ToolCallId: "c"}}})
		f.reported <- struct{}{}
		<-ctx.Done() // the SDK ends it at session/cancel
		return acp.PromptResponse{StopReason: acp.StopReasonCancelled}, nil
	case "fail":
		return acp.PromptResponse{}, &acp.RequestError{Code: -32603}
	}
	return acp.PromptResponse{StopReason: acp.StopReasonEndTurn}, nil
}

// logged is what the server logs, for a test.
type logged struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *logged) Write(p []byte) (int, error) { l.mu.Lock(); defer l.mu.Unlock(); return l.b.Write(p) }
func (l *logged) String() string              { l.mu.Lock(); defer l.mu.Unlock(); return l.b.String() }

// unsendable is the agent with its thread s1 open, the bridge on it, and the server's log.
func unsendable(t *testing.T) (*unsendableAgent, func(*http.Request) (*agent.Agent, error), *logged) {
	t.Helper()
	fake := &unsendableAgent{let: make(chan struct{}), reported: make(chan struct{}, 4), cancelled: make(chan struct{}, 4)}
	clientIn, agentOut := io.Pipe()
	agentIn, clientOut := io.Pipe()
	t.Cleanup(func() { clientIn.Close(); agentIn.Close() })
	fake.conn = acp.NewAgentSideConnection(fake, agentOut, agentIn)
	a, err := agent.New(t.Context(), struct {
		io.Reader
		io.Writer
	}{clientIn, clientOut}, agent.Options{Cwd: "/"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := a.NewThread(t.Context(), agent.Open{}); err != nil {
		t.Fatal(err)
	}
	log, was := &logged{}, slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(log, nil)))
	t.Cleanup(func() { slog.SetDefault(was) })
	return fake, func(*http.Request) (*agent.Agent, error) { return a, nil }, log
}

func input(run, text string) io.Reader {
	return strings.NewReader(`{"threadId":"s1","runId":"` + run + `","state":{"sessionId":"s1"},"messages":[{"id":"u-` + run + `","role":"user","content":"` + text + `"}],"tools":[],"context":[]}`)
}

type event struct{ Type, RunID, Message, Code string }

// sent is the events of an SSE body.
func sent(t *testing.T, body io.Reader) []event {
	t.Helper()
	raw, err := io.ReadAll(body)
	if err != nil {
		t.Fatalf("the stream did not end: %v, after %s", err, raw)
	}
	var out []event
	for _, line := range strings.Split(string(raw), "\n") {
		if data, ok := strings.CutPrefix(line, "data: "); ok {
			var e event
			if err := json.Unmarshal([]byte(data), &e); err != nil {
				t.Fatal(err)
			}
			out = append(out, e)
		}
	}
	return out
}

// failed checks a stream ends with the run's one RUN_ERROR, which says what could not be sent.
func failed(t *testing.T, es []event, run, what string) {
	t.Helper()
	ends := 0
	for _, e := range es {
		if e.Type == "RUN_ERROR" || e.Type == "RUN_FINISHED" {
			ends++
		}
	}
	if ends != 1 || es[len(es)-1].Type != "RUN_ERROR" {
		t.Fatalf("the stream is %+v, want it to end with its one RUN_ERROR", es)
	}
	if e := es[len(es)-1]; e.RunID != run || e.Code != "ENCODING_ERROR" || !strings.Contains(e.Message, "could not be sent") || !strings.Contains(e.Message, what) {
		t.Errorf("RUN_ERROR %+v, want run %s told %s could not be sent", e, run, what)
	}
}

func soon(t *testing.T, c <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-c:
	case <-time.After(5 * time.Second):
		t.Fatal("not in 5 s: " + what)
	}
}

// An event the stream can't carry ends the run for the page (RUN_ERROR) and the agent's turn with
// it (session/cancel): a rejoin is told the same, and the thread takes the next message.
func TestUnsendableEventFailsRun(t *testing.T) {
	fake, resolve, log := unsendable(t)
	srv := httptest.NewServer(server.Handler(resolve, server.Threads{}))
	defer srv.Close()
	client := &http.Client{Timeout: 5 * time.Second}
	do := func(method, path string, body io.Reader) *http.Response {
		t.Helper()
		req, _ := http.NewRequest(method, srv.URL+path, body)
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { res.Body.Close() })
		return res
	}

	failed(t, sent(t, do("POST", "/threads/s1/runs", input("r1", "bad")).Body), "r1", "TOOL_CALL_START")
	soon(t, fake.cancelled, "the agent's turn is cancelled")
	if !strings.Contains(log.String(), "an event could not be sent") {
		t.Errorf("logged %q, want the event that could not be sent", log)
	}

	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		var th struct{ Running bool }
		if err := json.NewDecoder(do("GET", "/threads/s1", nil).Body).Decode(&th); err != nil {
			t.Fatal(err)
		}
		if !th.Running {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the thread is still running")
		}
	}
	failed(t, sent(t, do("GET", "/threads/s1/stream", nil).Body), "r1", "TOOL_CALL_START")
	es := sent(t, do("POST", "/threads/s1/runs", input("r2", "hello")).Body)
	if len(es) == 0 || es[len(es)-1].Type != "RUN_FINISHED" {
		t.Errorf("the next run is %+v, want it to finish", es)
	}
	if len(fake.cancelled) != 0 {
		t.Error("a turn was cancelled after the failed one")
	}
}

// The rejoined run (GET /stream) fails as the run does: its reader is told and the turn stops.
func TestUnsendableEventFailsRejoin(t *testing.T) {
	fake, resolve, _ := unsendable(t)
	h := server.Handler(resolve, server.Threads{})
	ctx, leave := context.WithCancel(t.Context())
	leave() // the page that started the run is gone at once
	h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("POST", "/threads/s1/runs", input("r1", "bad")).WithContext(ctx))
	soon(t, fake.reported, "the agent reports its call")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("GET", "/threads/s1/stream", nil).WithContext(t.Context()))
	failed(t, sent(t, w.Body), "r1", "TOOL_CALL_START")
	soon(t, fake.cancelled, "the agent's turn is cancelled")
}

// The plain AG-UI endpoint is told too; its turn stops as when a client leaves.
func TestUnsendableEventFailsPlainRun(t *testing.T) {
	fake, resolve, _ := unsendable(t)
	srv := httptest.NewServer(server.AGUI(resolve))
	defer srv.Close()
	res, err := (&http.Client{Timeout: 5 * time.Second}).Post(srv.URL, "application/json", input("r1", "bad"))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	failed(t, sent(t, res.Body), "r1", "TOOL_CALL_START")
	soon(t, fake.cancelled, "the agent's turn is cancelled")
}

// A RUN_ERROR that itself can't be sent (an agent's error with no message) is told once.
func TestUnsendableRunError(t *testing.T) {
	_, resolve, _ := unsendable(t)
	w := httptest.NewRecorder()
	server.Handler(resolve, server.Threads{}).ServeHTTP(w, httptest.NewRequest("POST", "/threads/s1/runs", input("r1", "fail")))
	failed(t, sent(t, w.Body), "r1", "RUN_ERROR")
}

// brokenWriter is a connection that broke before the request's context says so.
type brokenWriter struct {
	*httptest.ResponseRecorder
	writes int
}

func (w *brokenWriter) Write([]byte) (int, error) { w.writes++; return 0, errors.New("broken pipe") }

// A reader that leaves is normal, whether its request ends or a write fails first: it is sent no
// RUN_ERROR, nothing is logged, and the turn goes on.
func TestLeavingReaderIsSilent(t *testing.T) {
	fake, resolve, log := unsendable(t)
	h := server.Handler(resolve, server.Threads{})
	ctx, leave := context.WithCancel(t.Context())
	w, done := httptest.NewRecorder(), make(chan struct{})
	go func() {
		h.ServeHTTP(w, httptest.NewRequest("POST", "/threads/s1/runs", input("r1", "wait")).WithContext(ctx))
		close(done)
	}()
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		s := httptest.NewRecorder()
		h.ServeHTTP(s, httptest.NewRequest("GET", "/threads/s1", nil))
		if strings.Contains(s.Body.String(), `"running":true`) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the run did not start")
		}
	}
	broken := &brokenWriter{ResponseRecorder: httptest.NewRecorder()}
	h.ServeHTTP(broken, httptest.NewRequest("GET", "/threads/s1/stream", nil))
	if broken.writes == 0 {
		t.Error("the broken reader was sent nothing: the test tests nothing")
	}
	leave()
	soon(t, done, "the reader's request ends")
	close(fake.let) // the event that can't be sent comes with nobody reading
	soon(t, fake.reported, "the agent reports its call")

	if strings.Contains(w.Body.String(), "RUN_ERROR") {
		t.Errorf("the reader that left was sent %s", w.Body)
	}
	if log.String() != "" {
		t.Errorf("logged %q, want nothing", log)
	}
	if len(fake.cancelled) != 0 {
		t.Error("the turn was cancelled: leaving only detaches")
	}
}
