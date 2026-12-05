package agent

import (
	"errors"
	"fmt"
	"testing"

	acp "github.com/coder/acp-go-sdk"
)

// Only the agent's "Resource not found" (-32002) is an unknown thread; its other errors are its
// failures, and pass as they are.
func TestRefused(t *testing.T) {
	notFound := acp.NewRequestError(-32002, "Resource not found", map[string]string{"sessionId": "s1"})
	for _, c := range []struct {
		err     error
		unknown bool
	}{
		{notFound, true},
		{fmt.Errorf("load: %w", notFound), true},
		{acp.NewInternalError(nil), false},
		{acp.NewAuthRequired(nil), false},
		{acp.NewInvalidParams(nil), false},
		{acp.NewMethodNotFound("session/load"), false},
		{errors.New("peer disconnected"), false},
	} {
		got := refused(c.err)
		if errors.Is(got, ErrUnknownThread) != c.unknown {
			t.Errorf("refused(%v) = %v, unknown thread %v", c.err, got, !c.unknown)
		}
		if !errors.Is(got, c.err) {
			t.Errorf("refused(%v) = %v, lost the agent's error", c.err, got)
		}
	}
	if refused(nil) != nil {
		t.Error("refused(nil) != nil")
	}
}
