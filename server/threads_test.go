package server_test

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	acp "github.com/coder/acp-go-sdk"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/server"
)

// closingAgent makes session s1 and keeps which sessions were closed and deleted; it deletes
// only when canDelete.
type closingAgent struct {
	acp.Agent // the rest: not called
	canDelete bool
	mu        sync.Mutex
	closed    []acp.SessionId
	deleted   []acp.SessionId
}

func (f *closingAgent) Initialize(context.Context, acp.InitializeRequest) (acp.InitializeResponse, error) {
	caps := acp.SessionCapabilities{Close: &acp.SessionCloseCapabilities{}}
	if f.canDelete {
		caps.Delete = &acp.SessionDeleteCapabilities{}
	}
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber,
		AgentCapabilities: acp.AgentCapabilities{SessionCapabilities: caps}}, nil
}

func (f *closingAgent) DeleteSession(_ context.Context, r acp.DeleteSessionRequest) (acp.DeleteSessionResponse, error) {
	f.mu.Lock()
	f.deleted = append(f.deleted, r.SessionId)
	f.mu.Unlock()
	return acp.DeleteSessionResponse{}, nil
}

func (*closingAgent) NewSession(context.Context, acp.NewSessionRequest) (acp.NewSessionResponse, error) {
	return acp.NewSessionResponse{SessionId: "s1"}, nil
}

func (f *closingAgent) CloseSession(_ context.Context, r acp.CloseSessionRequest) (acp.CloseSessionResponse, error) {
	f.mu.Lock()
	f.closed = append(f.closed, r.SessionId)
	f.mu.Unlock()
	return acp.CloseSessionResponse{}, nil
}

func (f *closingAgent) connect(t *testing.T) *agent.Agent {
	t.Helper()
	client, harness := net.Pipe()
	t.Cleanup(func() { client.Close(); harness.Close() })
	acp.NewAgentSideConnection(f, harness, harness)
	a, err := agent.New(t.Context(), client, agent.Options{Cwd: "/"})
	if err != nil {
		t.Fatal(err)
	}
	return a
}

// The host's Threads: GET /threads is its list; a new thread is recorded with it, and one it
// refuses is deleted (closed, by an agent that can't delete) and the request fails.
func TestThreads(t *testing.T) {
	for _, canDelete := range []bool{true, false} {
		testThreads(t, canDelete)
	}
}

func testThreads(t *testing.T, canDelete bool) {
	fake := &closingAgent{canDelete: canDelete}
	a := fake.connect(t)
	var created, forgot []string
	refuse, forgetFails := false, false
	h := server.Handler(func(*http.Request) (*agent.Agent, error) { return a, nil }, server.Threads{
		List: func(context.Context) ([]agent.Summary, error) {
			return []agent.Summary{{ID: "mine", Title: "Mine"}}, nil
		},
		Created: func(_ context.Context, id string) error {
			if refuse {
				return errors.New("not recorded")
			}
			created = append(created, id)
			return nil
		},
		Deleted: func(_ context.Context, id string) error {
			forgot = append(forgot, id)
			if forgetFails {
				return errors.New("not forgotten")
			}
			return nil
		},
	})
	do := func(method, path string) (int, string) {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader("{}")))
		return w.Code, strings.TrimSpace(w.Body.String())
	}

	if code, body := do("GET", "/threads"); code != 200 || body != `[{"id":"mine","title":"Mine","running":false,"updatedAt":0}]` {
		t.Errorf("GET /threads = %d %s, want the host's list", code, body)
	}
	if code, body := do("POST", "/threads"); code != 200 || body != `{"id":"s1"}` || strings.Join(created, ",") != "s1" {
		t.Errorf("POST /threads = %d %s, recorded %v; want s1, recorded", code, body, created)
	}
	refuse = true
	if code, _ := do("POST", "/threads"); code < 400 {
		t.Errorf("POST /threads the host refused = %d, want an error", code)
	}
	fake.mu.Lock()
	gone := fake.closed
	if canDelete {
		gone = fake.deleted
	}
	if len(gone) != 1 || gone[0] != "s1" || canDelete && len(fake.closed) != 0 {
		t.Errorf("delete %v: deleted %v, closed %v; want the refused thread gone", canDelete, fake.deleted, fake.closed)
	}
	fake.mu.Unlock()

	// A deleted thread is forgotten by the host; one the agent can't delete is not. The host failing
	// to forget it still answers success: the thread is gone.
	for _, fails := range []bool{false, true} {
		forgetFails, forgot = fails, nil
		code, _ := do("DELETE", "/threads/s1")
		want, wantForgot := http.StatusNoContent, "s1"
		if !canDelete {
			want, wantForgot = http.StatusNotImplemented, ""
		}
		if code != want || strings.Join(forgot, ",") != wantForgot {
			t.Errorf("delete %v, forget fails %v: DELETE = %d, forgot %v; want %d, %q", canDelete, fails, code, forgot, want, wantForgot)
		}
	}
}

func TestResolveError(t *testing.T) {
	for _, tt := range []struct {
		err  error
		want int
	}{
		{server.ErrForbidden, http.StatusForbidden},
		{agent.ErrUnknownThread, http.StatusServiceUnavailable},
	} {
		h := server.Handler(func(*http.Request) (*agent.Agent, error) { return nil, tt.err }, server.Threads{})
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", "/threads", nil))
		if w.Code != tt.want {
			t.Errorf("resolve error %v = %d, want %d", tt.err, w.Code, tt.want)
		}
	}
}

func TestThreadsAllow(t *testing.T) {
	fake := &closingAgent{canDelete: true}
	a := fake.connect(t)

	var (
		allowErr error
		checked  []string
	)
	h := server.Handler(func(*http.Request) (*agent.Agent, error) { return a, nil }, server.Threads{
		Allow: func(_ context.Context, id string) (bool, error) {
			checked = append(checked, id)
			if allowErr != nil {
				return false, allowErr
			}
			return id == "mine", nil
		},
	})

	// Every thread-scoped route enforces Allow without the caller inspecting URLs.
	threadRoutes := []struct{ method, path string }{
		{"GET", "/threads/other"},
		{"POST", "/threads/other"},
		{"GET", "/threads/other/stream"},
		{"GET", "/threads/other/state"},
		{"POST", "/threads/other/state"},
		{"POST", "/threads/other/runs"},
		{"POST", "/threads/other/cancel"},
		{"POST", "/threads/other/steer"},
		{"POST", "/threads/other/fork"},
		{"POST", "/threads/other/title"},
		{"DELETE", "/threads/other"},
		{"POST", "/threads/other/mcp-apps"},
	}
	for _, rt := range threadRoutes {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(rt.method, rt.path, strings.NewReader("{}")))
		if w.Code != http.StatusForbidden {
			t.Errorf("%s %s = %d, want 403", rt.method, rt.path, w.Code)
		}
	}
	if len(checked) != len(threadRoutes) {
		t.Fatalf("Allow called %d times, want %d", len(checked), len(threadRoutes))
	}

	// Non-thread routes do not invoke Allow.
	checked = nil
	for _, rt := range []struct{ method, path string }{
		{"GET", "/capabilities"},
		{"GET", "/auth"},
		{"POST", "/threads"},
	} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(rt.method, rt.path, strings.NewReader("{}")))
		if w.Code == http.StatusForbidden {
			t.Errorf("%s %s = 403, want non-thread route allowed", rt.method, rt.path)
		}
	}
	if len(checked) != 0 {
		t.Errorf("non-thread routes called Allow with %v", checked)
	}

	// An error from Allow answers 503 (never 403).
	for _, err := range []error{errors.New("db down"), server.ErrForbidden, agent.ErrUnknownThread} {
		allowErr = err
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", "/threads/mine", nil))
		if w.Code != http.StatusServiceUnavailable {
			t.Errorf("Allow error %v = %d, want 503", err, w.Code)
		}
	}
}
