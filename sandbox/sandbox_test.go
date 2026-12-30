package sandbox

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPage(t *testing.T) {
	h := Handler()
	for path, code := range map[string]int{"/": 200, "/sandbox.html": 200, "/index.html": 404, "/agent/threads": 404} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
		if rec.Code != code {
			t.Errorf("GET %s: %d, want %d", path, rec.Code, code)
		}
		if code == 200 && !strings.Contains(rec.Body.String(), "ui/notifications/sandbox-proxy-ready") {
			t.Errorf("GET %s: not the sandbox page", path)
		}
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("POST", "/", nil))
	if rec.Code != http.StatusNotFound {
		t.Errorf("POST /: %d", rec.Code)
	}
}
