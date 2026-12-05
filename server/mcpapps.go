package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// POST /threads/{id}/mcp-apps {method, params}: what the page's MCP Apps ask of the thread's own MCP
// servers (agent.Options.Servers), by params.serverId: the chat's MCP app views (packages/ui,
// mcp-apps.tsx; the methods of assistant-ui's docs, MCP Apps, "Route handler"), and tools/list for
// an app's toolInfo. The MCP clients are the bridge's, so the servers' transport and credentials
// stay out of the browser.
func mcpApps(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Method string `json:"method"`
		Params struct {
			ServerID  string `json:"serverId"`
			URI       string `json:"uri"`
			Name      string `json:"name"`
			Arguments any    `json:"arguments"`
			Cursor    string `json:"cursor"`
		} `json:"params"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		return errors.Join(agent.ErrBadInput, err)
	}
	cs, tools, err := a.Server(r.PathValue("id"), in.Params.ServerID)
	if err != nil {
		return err
	}
	ctx, p := r.Context(), in.Params
	thread := mcp.Meta{agent.MetaSessionID: r.PathValue("id")} // an app's call, for its thread: no agent tool call
	var out any
	switch in.Method {
	case "mcp-apps/read-resource": // the app's HTML and its _meta.ui (CSP, permissions)
		var res *mcp.ReadResourceResult
		if res, err = cs.ReadResource(ctx, &mcp.ReadResourceParams{URI: p.URI}); err != nil {
			break
		}
		app := map[string]any{"uri": p.URI, "mimeType": "text/html;profile=mcp-app", "html": ""}
		for _, c := range res.Contents {
			if c.URI == p.URI {
				app["html"], app["meta"] = c.Text, c.Meta["ui"]
			}
		}
		if app["meta"] == nil { // the docs: fall back to the resource's entry in resources/list
			if list, e := cs.ListResources(ctx, nil); e == nil {
				for _, res := range list.Resources {
					if res.URI == p.URI {
						app["meta"] = res.Meta["ui"]
					}
				}
			}
		}
		out = app
	case "tools/list": // the page's toolInfo for an app: the tools as the server listed them
		out = map[string]any{"tools": tools}
	case "tools/call": // what an app asks of its own server, but not a tool the server hides from apps
		i := slices.IndexFunc(tools, func(t *mcp.Tool) bool { return t.Name == p.Name })
		if i < 0 || !forApps(tools[i]) {
			return fmt.Errorf("%w: not a tool this app may call: %s", ErrForbidden, p.Name)
		}
		out, err = cs.CallTool(ctx, &mcp.CallToolParams{Name: p.Name, Arguments: p.Arguments, Meta: thread})
	case "resources/read":
		out, err = cs.ReadResource(ctx, &mcp.ReadResourceParams{URI: p.URI, Meta: thread})
	case "resources/list":
		out, err = cs.ListResources(ctx, &mcp.ListResourcesParams{Cursor: p.Cursor})
	default:
		return fmt.Errorf("%w: unsupported method %q", agent.ErrBadInput, in.Method)
	}
	if err != nil { // the MCP server's
		http.Error(w, err.Error(), http.StatusBadGateway)
		return nil
	}
	return reply(w, out)
}

// forApps reports whether an app may call the tool: the MCP Apps spec's _meta.ui.visibility,
// which leaves out "app" for a tool only the model may call (absent means both).
func forApps(t *mcp.Tool) bool {
	ui, _ := t.Meta["ui"].(map[string]any)
	v, ok := ui["visibility"].([]any)
	return !ok || slices.Contains(v, any("app"))
}
