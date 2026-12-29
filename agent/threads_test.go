package agent

import (
	"context"
	"net"
	"slices"
	"sync/atomic"
	"testing"

	acp "github.com/coder/acp-go-sdk"
)

type threadListAgent struct {
	acp.Agent
	pages map[string]acp.ListSessionsResponse
	calls atomic.Int32
}

func (*threadListAgent) Initialize(context.Context, acp.InitializeRequest) (acp.InitializeResponse, error) {
	caps := acp.SessionCapabilities{List: &acp.SessionListCapabilities{}}
	return acp.InitializeResponse{ProtocolVersion: acp.ProtocolVersionNumber,
		AgentCapabilities: acp.AgentCapabilities{SessionCapabilities: caps}}, nil
}

func (f *threadListAgent) ListSessions(_ context.Context, r acp.ListSessionsRequest) (acp.ListSessionsResponse, error) {
	f.calls.Add(1)
	var cursor string
	if r.Cursor != nil {
		cursor = *r.Cursor
	}
	page, ok := f.pages[cursor]
	if !ok || r.Cwd == nil || *r.Cwd != "/work" {
		return acp.ListSessionsResponse{}, acp.NewInvalidParams(r)
	}
	return page, nil
}

func (f *threadListAgent) connect(t *testing.T) *Agent {
	t.Helper()
	client, harness := net.Pipe()
	t.Cleanup(func() { client.Close(); harness.Close() })
	acp.NewAgentSideConnection(f, harness, harness)
	a, err := New(t.Context(), client, Options{CwdFor: func(context.Context) string { return "/work" }})
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func TestThreadsByID(t *testing.T) {
	f := &threadListAgent{pages: map[string]acp.ListSessionsResponse{
		"": {Sessions: []acp.SessionInfo{
			{SessionId: "other", Cwd: "/work"},
			{SessionId: "a", Cwd: "/work", Title: new("A"), UpdatedAt: new("1970-01-01T00:00:01.500Z")},
		}, NextCursor: new("empty")},
		"empty": {Sessions: []acp.SessionInfo{}, NextCursor: new("more")},
		"more": {Sessions: []acp.SessionInfo{
			{SessionId: "b", Cwd: "/work", UpdatedAt: new("1970-01-01T00:00:02Z")},
		}, NextCursor: new("last")},
		"last": {Sessions: []acp.SessionInfo{{SessionId: "c", Cwd: "/work"}}},
	}}
	a := f.connect(t)
	a.session("b").prompting = true
	first := Summary{ID: "a", Title: "A", UpdatedAt: 1.5}
	second := Summary{ID: "b", UpdatedAt: 2, Running: true}
	for _, tc := range []struct {
		ids   []string
		want  []Summary
		pages int32
	}{
		{nil, []Summary{}, 0},
		{[]string{}, []Summary{}, 0},
		{[]string{"a", "a"}, []Summary{first}, 1},
		{[]string{"a", "b"}, []Summary{second, first}, 3},
		{[]string{"b", "missing"}, []Summary{second}, 4},
	} {
		f.calls.Store(0)
		got, err := a.ThreadsByID(t.Context(), tc.ids)
		if err != nil || got == nil || !slices.Equal(got, tc.want) || f.calls.Load() != tc.pages {
			t.Errorf("ThreadsByID(%v) = %+v, %v in %d pages, want %+v in %d", tc.ids, got, err, f.calls.Load(), tc.want, tc.pages)
		}
	}
	got, err := a.Threads(t.Context())
	want := []Summary{second, first, {ID: "other"}, {ID: "c"}}
	if err != nil || !slices.Equal(got, want) {
		t.Errorf("Threads = %+v, %v, want %+v", got, err, want)
	}
}

// A failure on a later page must not give the host a partial list.
func TestThreadsByIDListError(t *testing.T) {
	f := &threadListAgent{pages: map[string]acp.ListSessionsResponse{
		"": {Sessions: []acp.SessionInfo{{SessionId: "a", Cwd: "/work"}}, NextCursor: new("unavailable")},
	}}
	a := f.connect(t)
	if got, err := a.ThreadsByID(t.Context(), []string{"a", "b"}); err == nil || got != nil {
		t.Errorf("ThreadsByID = %+v, %v, want only an error", got, err)
	}
}
