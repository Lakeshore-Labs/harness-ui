package server_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/server"
)

func TestAllowRunsBeforeResolve(t *testing.T) {
	var resolved atomic.Int32
	h := server.ThreadsHandler(func(*http.Request) (*agent.Agent, error) {
		resolved.Add(1)
		return nil, errors.New("should not resolve when forbidden")
	}, server.Threads{
		Allow: func(context.Context, string) (bool, error) { return false, nil },
	})

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/threads/t1", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("GET /threads/t1 = %d, want 403", rec.Code)
	}
	if resolved.Load() != 0 {
		t.Fatalf("resolve called %d times, want 0", resolved.Load())
	}

	// ThreadsHandler must not expose /auth routes.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/auth", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("GET /auth on ThreadsHandler = %d, want 404", rec.Code)
	}
}

func TestDeleteHookPropagatesError(t *testing.T) {
	h := server.ThreadsHandler(func(*http.Request) (*agent.Agent, error) {
		return &agent.Agent{}, nil
	}, server.Threads{
		Allow: func(context.Context, string) (bool, error) { return true, nil },
		Delete: func(_ context.Context, id string, _ func(context.Context) error) error {
			if id == "busy" {
				return agent.ErrBusy
			}
			return nil
		},
	})

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/threads/busy", nil))
	if rec.Code != http.StatusConflict {
		t.Fatalf("DELETE /threads/busy = %d, want 409", rec.Code)
	}

	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/threads/ok", nil))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE /threads/ok = %d, want 204", rec.Code)
	}
}
