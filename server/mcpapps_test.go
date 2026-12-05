package server

import (
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// An app may call a tool unless the tool's _meta.ui.visibility leaves "app" out (MCP Apps spec).
func TestForApps(t *testing.T) {
	for _, c := range []struct {
		meta mcp.Meta
		want bool
	}{
		{nil, true},
		{mcp.Meta{"ui": map[string]any{"resourceUri": "ui://x"}}, true},
		{mcp.Meta{"ui": map[string]any{"visibility": []any{"model", "app"}}}, true},
		{mcp.Meta{"ui": map[string]any{"visibility": []any{"model"}}}, false},
	} {
		if got := forApps(&mcp.Tool{Name: "t", Meta: c.meta}); got != c.want {
			t.Errorf("forApps(%v) = %v, want %v", c.meta, got, c.want)
		}
	}
}
