package agent

import (
	"context"
	"encoding/json"
	"iter"
	"testing"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	acp "github.com/coder/acp-go-sdk"
)

// TestState: the state stream sends the state, then only what the agent changes, also between
// runs: a state update is one delta, an update that is not state sends nothing, a withdrawn key is
// removed.
func TestState(t *testing.T) {
	a := &Agent{sessions: map[acp.SessionId]*session{}, apps: map[acp.McpServerAcpId]*appTools{}}
	s := a.session("x")
	s.loaded.Do(func() {}) // live already: State must not load it
	es, err := a.State(context.Background(), "x", Open{})
	if err != nil {
		t.Fatal(err)
	}
	next, stop := iter.Pull(es)
	defer stop()

	if e, _ := next(); e.Type() != events.EventTypeStateSnapshot {
		t.Fatalf("first event %s, want a snapshot", e.Type())
	}
	update := func(u acp.SessionUpdate) { s.update(acp.SessionNotification{SessionId: "x", Update: u}) }
	update(acp.SessionUpdate{AgentMessageChunk: &acp.SessionUpdateAgentMessageChunk{Content: acp.TextBlock("hi")}}) // not state
	update(acp.SessionUpdate{AvailableCommandsUpdate: &acp.SessionAvailableCommandsUpdate{
		AvailableCommands: []acp.AvailableCommand{{Name: "compact", Description: "Compact"}}}})
	if got := delta(t, next); got != `[{"op":"add","path":"/commands","value":[{"description":"Compact","name":"compact"}]}]` {
		t.Fatalf("delta %s", got)
	}
	update(acp.SessionUpdate{AvailableCommandsUpdate: &acp.SessionAvailableCommandsUpdate{AvailableCommands: []acp.AvailableCommand{}}})
	if got := delta(t, next); got != `[{"op":"remove","path":"/commands"}]` {
		t.Fatalf("delta %s", got)
	}
}

func delta(t *testing.T, next func() (events.Event, bool)) string {
	t.Helper()
	e, ok := next()
	d, isDelta := e.(*events.StateDeltaEvent)
	if !ok || !isDelta {
		t.Fatalf("got %v, want a delta", e)
	}
	raw, _ := json.Marshal(d.Delta)
	return string(raw)
}

// TestStateInUse: a thread a page follows the state of is in use: Close refuses it, as during a
// turn, and once the page stops following it Close drops it. A thread dropped anyway (deleted)
// ends its state stream, which would otherwise wait on a session no longer live.
func TestStateInUse(t *testing.T) {
	a := &Agent{sessions: map[acp.SessionId]*session{}, apps: map[acp.McpServerAcpId]*appTools{}}
	follow := func() (func() (events.Event, bool), func()) {
		s := a.session("x")
		s.loaded.Do(func() {})
		es, err := a.State(context.Background(), "x", Open{})
		if err != nil {
			t.Fatal(err)
		}
		next, stop := iter.Pull(es)
		if _, ok := next(); !ok {
			t.Fatal("no snapshot")
		}
		return next, stop
	}
	_, stop := follow()
	if err := a.Close(context.Background(), "x"); err != ErrBusy {
		t.Fatalf("Close while followed: %v, want ErrBusy", err)
	}
	stop()
	if err := a.Close(context.Background(), "x"); err != nil || a.existing("x") != nil {
		t.Fatalf("Close once no longer followed: %v, still live %v", err, a.existing("x") != nil)
	}

	next, stop := follow()
	defer stop()
	if err := a.release("x", false); err != nil {
		t.Fatal(err)
	}
	if e, ok := next(); ok {
		t.Fatalf("stream of a dropped thread went on: %v", e)
	}
}

// TestCloseNotLive: a thread not live here has nothing to close, so the agent isn't asked (no
// connection is touched): a host may Close every thread it lists.
func TestCloseNotLive(t *testing.T) {
	a := &Agent{sessions: map[acp.SessionId]*session{}, apps: map[acp.McpServerAcpId]*appTools{}}
	a.caps.Close = &acp.SessionCloseCapabilities{}
	if err := a.Close(context.Background(), "stored-not-open"); err != nil {
		t.Fatal(err)
	}
}
