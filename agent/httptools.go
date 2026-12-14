package agent

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"strings"
	"sync"

	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// httpTools serves the app's tools over MCP's Streamable HTTP, to an agent that reaches MCP
// servers over HTTP but not over ACP (mcpCapabilities http, not acp). It listens on loopback, so
// it serves an agent on the same host, as one the host starts is; each server is at a path of its
// own, 128 random bits, that only the agent is told (session/new, session/load).
type httpTools struct {
	mu      sync.Mutex
	ln      net.Listener
	closed  bool
	servers map[string]http.Handler // path → its server's handler
}

// add serves p, and is how the agent is told about it.
func (h *httpTools) add(p *appTools) (acp.McpServer, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return acp.McpServer{}, errors.New("agent: the connection has ended")
	}
	if h.ln == nil {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return acp.McpServer{}, err
		}
		h.ln, h.servers = ln, map[string]http.Handler{}
		go http.Serve(ln, http.HandlerFunc(h.serve))
	}
	b := make([]byte, 16)
	rand.Read(b)
	p.path = "mcp/" + hex.EncodeToString(b)
	h.servers[p.path] = mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return p.srv }, nil)
	url := "http://" + h.ln.Addr().String() + "/" + p.path
	return acp.McpServer{Http: &acp.McpServerHttpInline{Name: p.name, Url: url, Headers: []acp.HttpHeader{}}}, nil
}

func (h *httpTools) serve(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	s := h.servers[strings.TrimPrefix(r.URL.Path, "/")]
	h.mu.Unlock()
	if s == nil {
		http.NotFound(w, r)
		return
	}
	s.ServeHTTP(w, r)
}

// remove stops serving p; p.close ends the sessions it had.
func (h *httpTools) remove(p *appTools) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.servers, p.path)
}

// close stops serving, for good.
func (h *httpTools) close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.closed = true
	if h.ln != nil {
		h.ln.Close()
	}
}
