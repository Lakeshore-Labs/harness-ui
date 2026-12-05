package server_test

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/server"
)

// The plain AG-UI endpoint is the host's to mount: Handler has no route for it, and AGUI takes only POST.
func TestAGUIMountedByHost(t *testing.T) {
	resolve := func(*http.Request) (*agent.Agent, error) { t.Fatal("resolved"); return nil, nil }
	for _, c := range []struct {
		h      http.Handler
		method string
		want   int
	}{
		{server.Handler(resolve, server.Threads{}), "POST", http.StatusNotFound},
		{server.AGUI(resolve), "GET", http.StatusMethodNotAllowed},
	} {
		w := httptest.NewRecorder()
		c.h.ServeHTTP(w, httptest.NewRequest(c.method, "/agent", nil))
		if w.Code != c.want {
			t.Errorf("%s /agent: %d, want %d", c.method, w.Code, c.want)
		}
	}
}
