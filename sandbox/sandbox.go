// Package sandbox serves the MCP Apps sandbox proxy page of the ext-apps SDK's basic-host (NOTICE),
// as basic-host's serve.ts serves it: the page at / and /sandbox.html, with the
// view's CSP from the ?csp= query (the resource's _meta.ui.csp) as an HTTP header, never cached.
// MCP Apps: the Host and the frame MUST have different origins, and the frame's document MUST be
// served by a server the Host controls, with CSP headers. A host serves Handler on an origin other
// than its page's (a second port, as basic-host does, or a subdomain, as the CLI does) and gives its
// address to AgentProvider's mcpAppsSandboxUrl. The page runs only in a
// page of the host's origins (its referrer check): Handler's hosts, else basic-host's
// http://localhost and http://127.0.0.1.
package sandbox

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"log"
	"net/http"
	"net/url"
	"strings"
)

//go:embed sandbox.html
var page []byte

// Handler is serve.ts's sandbox server, for pages of the hosts' origins (such as
// "https://app.example.com"), or of http://localhost and http://127.0.0.1 when none are given. A host may start with
// "*." ("https://*.apps.example.com"): every subdomain of the rest, one or more labels deep and not the rest itself,
// the scheme and port exact, as a CSP host-source (frame-ancestors) matches.
// An entry that is not an origin panics, as a bad pattern does in http.ServeMux.
func Handler(hosts ...string) http.Handler {
	page := page
	if len(hosts) > 0 {
		origins := make([]string, len(hosts))
		for i, h := range hosts {
			u, err := url.Parse(h)
			if err == nil && strings.Contains(strings.TrimPrefix(u.Host, "*."), "*") { // a "*" only as the whole first label
				err = url.InvalidHostError(u.Host)
			}
			if err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Host == "" || u.Path != "" && u.Path != "/" || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
				panic("sandbox: not an origin: " + h)
			}
			host := strings.ToLower(u.Host) // as a browser writes an origin: no default port
			host = strings.TrimSuffix(host, map[string]string{"http": ":80", "https": ":443"}[u.Scheme])
			origins[i] = u.Scheme + "://" + host
		}
		list, _ := json.Marshal(origins) // escapes <, > and &: safe in the script
		page = bytes.Replace(page, []byte("/*hosts*/null"), list, 1)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" && r.URL.Path != "/sandbox.html" || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
			http.Error(w, "Only sandbox.html is served on this port", http.StatusNotFound)
			return
		}
		// Parse CSP config from query param: ?csp=<url-encoded-json>
		var csp *resourceCSP
		if q := r.URL.Query().Get("csp"); q != "" {
			if err := json.Unmarshal([]byte(q), &csp); err != nil {
				log.Printf("[Sandbox] Invalid CSP query param: %v", err)
				csp = nil
			}
		}
		h := w.Header()
		h.Set("Content-Security-Policy", cspHeader(csp)) // tamper-proof unlike meta tags
		// Prevent caching to ensure fresh CSP on each load
		h.Set("Cache-Control", "no-cache, no-store, must-revalidate")
		h.Set("Pragma", "no-cache")
		h.Set("Expires", "0")
		h.Set("Content-Type", "text/html; charset=utf-8")
		w.Write(page)
	})
}

// resourceCSP is McpUiResourceCsp (MCP Apps, a UI resource's _meta.ui.csp). A field that is not a
// list of strings leaves the whole value unread, as an invalid ?csp= does.
type resourceCSP struct {
	ConnectDomains  []any `json:"connectDomains"`
	ResourceDomains []any `json:"resourceDomains"`
	FrameDomains    []any `json:"frameDomains"`
	BaseURIDomains  []any `json:"baseUriDomains"`
}

// sanitize keeps the domain entries that cannot inject into the header (serve.ts's
// sanitizeCspDomains): none with `;` or a newline (a new directive), a quote (a keyword such as
// 'unsafe-eval') or a space (more than one source), and only strings.
func sanitize(domains []any) string {
	var kept []string
	for _, d := range domains {
		if s, ok := d.(string); ok && !strings.ContainsAny(s, ";\r\n'\" ") {
			kept = append(kept, s)
		}
	}
	return strings.Join(kept, " ")
}

// cspHeader is serve.ts's buildCspHeader.
func cspHeader(csp *resourceCSP) string {
	if csp == nil {
		csp = &resourceCSP{}
	}
	resource, connect := sanitize(csp.ResourceDomains), sanitize(csp.ConnectDomains)
	frame, base := sanitize(csp.FrameDomains), sanitize(csp.BaseURIDomains)
	trim := strings.TrimSpace
	directives := []string{
		// Default: allow same-origin + inline styles/scripts (needed for bundled apps)
		"default-src 'self' 'unsafe-inline'",
		// Scripts: same-origin + inline + eval (some libs need eval) + blob (workers) + specified domains
		trim("script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: " + resource),
		// Styles: same-origin + inline + specified domains
		trim("style-src 'self' 'unsafe-inline' blob: data: " + resource),
		// Images: same-origin + data/blob URIs + specified domains
		trim("img-src 'self' data: blob: " + resource),
		// Fonts: same-origin + data/blob URIs + specified domains
		trim("font-src 'self' data: blob: " + resource),
		// Media (audio/video): same-origin + data/blob URIs + specified domains
		trim("media-src 'self' data: blob: " + resource),
		// Network requests: same-origin + specified API/tile domains
		trim("connect-src 'self' " + connect),
		// Workers: same-origin + blob (dynamic workers) + specified domains
		trim("worker-src 'self' blob: " + resource),
		// Nested iframes: use frameDomains if provided, otherwise block all
		or(frame, "frame-src ", "frame-src 'none'"),
		// Plugins: always blocked (defense in depth)
		"object-src 'none'",
		// Base URI: use baseUriDomains if provided, otherwise block all
		or(base, "base-uri ", "base-uri 'none'"),
	}
	return strings.Join(directives, "; ")
}

// or is serve.ts's `domains ? "<directive> domains" : "<default>"`.
func or(domains, directive, none string) string {
	if domains == "" {
		return none
	}
	return directive + domains
}
