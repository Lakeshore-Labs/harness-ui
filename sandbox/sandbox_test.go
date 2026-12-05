package sandbox

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os/exec"
	"strings"
	"testing"
)

// The page's CSP header is basic-host's for the ?csp= it is given, and the page is never cached.
func TestCSPHeader(t *testing.T) {
	h := Handler()
	for _, c := range []struct{ name, csp, want string }{
		{"none", "", "default-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'self' 'unsafe-inline' blob: data:; img-src 'self' data: blob:; font-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; frame-src 'none'; object-src 'none'; base-uri 'none'"},
		{"domains", `{"connectDomains":["https://api.example.com"],"resourceDomains":["https://cdn.example.com","https://fonts.example.com"],"frameDomains":["https://www.youtube.com"],"baseUriDomains":["https://cdn.example.com"]}`,
			"default-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: https://cdn.example.com https://fonts.example.com; style-src 'self' 'unsafe-inline' blob: data: https://cdn.example.com https://fonts.example.com; img-src 'self' data: blob: https://cdn.example.com https://fonts.example.com; font-src 'self' data: blob: https://cdn.example.com https://fonts.example.com; media-src 'self' data: blob: https://cdn.example.com https://fonts.example.com; connect-src 'self' https://api.example.com; worker-src 'self' blob: https://cdn.example.com https://fonts.example.com; frame-src https://www.youtube.com; object-src 'none'; base-uri https://cdn.example.com"},
		{"injection dropped", `{"connectDomains":["https://a.example; script-src *","'unsafe-eval'","https://b.example https://c.example",7,"https://ok.example"]}`,
			"connect-src 'self' https://ok.example;"},
		{"invalid json", `{"connectDomains":`, "connect-src 'self'; worker-src"},
	} {
		target := "/sandbox.html"
		if c.csp != "" {
			target += "?csp=" + url.QueryEscape(c.csp)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest("GET", target, nil))
		got := rec.Header().Get("Content-Security-Policy")
		if !strings.Contains(got, c.want) {
			t.Errorf("%s: CSP %q, want it to contain %q", c.name, got, c.want)
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-cache, no-store, must-revalidate" {
			t.Errorf("%s: Cache-Control %q", c.name, cc)
		}
	}
}

// Only the page is served, and only to GET or HEAD.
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

// The page runs in pages of the host's origins, written as a browser writes an origin; with none,
// in basic-host's local ones. Anything but an origin panics.
func TestHosts(t *testing.T) {
	body := func(h http.Handler) string {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest("GET", "/", nil))
		return rec.Body.String()
	}
	if b := body(Handler()); !strings.Contains(b, "const ALLOWED_HOST_ORIGINS = /*hosts*/null;") {
		t.Error("no hosts: the page should keep basic-host's local check")
	}
	b := body(Handler("https://App.example.com:443/", "http://localhost:5173"))
	if !strings.Contains(b, `const ALLOWED_HOST_ORIGINS = ["https://app.example.com","http://localhost:5173"];`) {
		t.Errorf("hosts not in the page: %s", b[strings.Index(b, "ALLOWED_HOST_ORIGINS"):][:120])
	}
	for _, bad := range []string{"app.example.com", "https://app.example.com/path", "ftp://x", "https://a.example?q", "https://u@a.example", "https://*", "https://a.*.example.com", "https://*a.example.com", "https://*.*.example.com"} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("Handler(%q) did not panic", bad)
				}
			}()
			Handler(bad)
		}()
	}
}

// A host that starts with "*." allows every subdomain of the rest, any depth, and nothing else: not the rest itself,
// another scheme or port, or a name that only ends with it. The page's own check, run in node.
func TestWildcardHost(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("no node")
	}
	rec := httptest.NewRecorder()
	Handler("https://*.Apps.example.com", "https://shell.example.com").ServeHTTP(rec, httptest.NewRequest("GET", "/", nil))
	b := rec.Body.String()
	from, to := strings.Index(b, "const ALLOWED_HOST_ORIGINS"), strings.Index(b, "if (window.self === window.top)")
	script := b[from:to] + `
const want = {
  "https://a.apps.example.com/x": true, "https://a.b.apps.example.com/": true, "https://shell.example.com/": true,
  "https://apps.example.com/": false, "http://a.apps.example.com/": false, "https://a.apps.example.com:8443/": false,
  "https://evilapps.example.com/": false, "https://a.apps.example.com.evil.com/": false, "https://other.example.com/": false,
};
const wrong = Object.entries(want).filter(([url, ok]) => allowedReferrer(url) !== ok).map(([url]) => url);
if (wrong.length) { console.log(wrong.join(" ")); process.exit(1); }`
	if out, err := exec.Command(node, "-e", script).CombinedOutput(); err != nil {
		t.Errorf("wrong for: %s (%v)", out, err)
	}
}
