// Package sandbox keeps the original import path for MCP Apps hosts.
package sandbox

import (
	"net/http"

	"github.com/Lakeshore-Labs/mcpbox/sandbox"
)

// Handler serves the MCP Apps proxy on a separate origin for the given hosts.
// New hosts can import github.com/Lakeshore-Labs/mcpbox/sandbox directly.
func Handler(hosts ...string) http.Handler { return sandbox.Handler(hosts...) }
