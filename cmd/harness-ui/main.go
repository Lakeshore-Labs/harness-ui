// harness-ui starts an ACP agent and serves a chat UI for it: the built UI at /, the agent's routes
// (server.Handler) under /agent, and plain AG-UI (server.AGUI) for any AG-UI client at POST /agent
// (-agui: the URL a client already uses).
//
//	harness-ui [flags] -- <acp agent command> [args]   any ACP agent (README: each harness's command)
//
// Flags: [-addr :8100] [-agui /agent] [-cwd dir] [-system text | -system-file path] [-mcp "name command args..."] [-mcp-serve "name command args..." | "name url"] [-local] [-auth method]
package main

import (
	"context"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"

	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/apps/web"
	"github.com/Lakeshore-Labs/harness-ui/sandbox"
	"github.com/Lakeshore-Labs/harness-ui/server"
)

func appTools(name string) *mcp.Implementation {
	if name == "" {
		return nil
	}
	return &mcp.Implementation{Name: name, Version: "dev"}
}

func options(dir string, servers []acp.McpServer, app string, local bool) agent.Options {
	opts := agent.Options{Cwd: dir, MCPServers: servers, AppTools: appTools(app)}
	if local {
		opts.Files, opts.Terminals = localFiles{}, &localTerminals{cwd: dir, all: map[acp.TerminalId]*terminal{}}
	}
	return opts
}

// servers connects the -mcp-serve servers afresh for each session that opens: a stdio command, or
// an HTTP endpoint signed in with token when it is not empty.
func servers(specs [][]string, token string) func(context.Context, string) (agent.Session, error) {
	if len(specs) == 0 {
		return nil
	}
	return func(ctx context.Context, _ string) (agent.Session, error) {
		m := map[string]*mcp.ClientSession{}
		for _, f := range specs {
			var t mcp.Transport = &mcp.CommandTransport{Command: exec.Command(f[1], f[2:]...)}
			if strings.HasPrefix(f[1], "http://") || strings.HasPrefix(f[1], "https://") {
				h := &mcp.StreamableClientTransport{Endpoint: f[1]}
				if token != "" {
					h.HTTPClient = &http.Client{Transport: bearer(token)}
				}
				t = h
			}
			cs, err := mcp.NewClient(&mcp.Implementation{Name: "harness-ui", Version: "dev"}, &mcp.ClientOptions{ElicitationHandler: agent.Elicit}).Connect(ctx, t, nil) // its questions asked in the thread
			if err != nil {
				for _, c := range m {
					c.Close()
				}
				return agent.Session{}, fmt.Errorf("mcp server %s: %w", f[0], err)
			}
			m[f[0]] = cs
		}
		return agent.Session{Servers: m}, nil
	}
}

// bearer adds an Authorization header to every request (an HTTP MCP server's sign-in).
type bearer string

func (b bearer) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("Authorization", "Bearer "+string(b))
	return http.DefaultTransport.RoundTrip(r)
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	addr := flag.String("addr", ":8100", "listen address")
	aguiPath := flag.String("agui", "/agent", "the path of the plain AG-UI endpoint, for any AG-UI client (POST a RunAgentInput)")
	cwd := flag.String("cwd", ".", "agent working directory")
	var mcpServers []acp.McpServer // stdio MCP servers for every session: -mcp "name command args..."
	flag.Func("mcp", "a stdio MCP server for the agent: \"name command args...\" (repeatable)", func(v string) error {
		f := strings.Fields(v)
		if len(f) < 2 {
			return fmt.Errorf("want \"name command args...\"")
		}
		mcpServers = append(mcpServers, acp.McpServer{Stdio: &acp.McpServerStdio{Name: f[0], Command: f[1], Args: append([]string{}, f[2:]...), Env: []acp.EnvVariable{}}})
		return nil
	})
	var served [][]string // MCP servers the bridge serves to the agent itself, each session its own
	flag.Func("mcp-serve", "an MCP server served through the bridge, so its tools' own UI shows: \"name command args...\" or \"name https://...\" (repeatable; an HTTP one's bearer from $MCP_SERVE_TOKEN)", func(v string) error {
		f := strings.Fields(v)
		if len(f) < 2 {
			return fmt.Errorf("want \"name command args...\" or \"name url\"")
		}
		served = append(served, f)
		return nil
	})
	app := flag.String("app-tools", "web", "the MCP server name the agent sees the page's tools under (\"\": none)")
	local := flag.Bool("local", false, "answer the agent's file and terminal requests on this machine (development only)")
	auth := flag.String("auth", "", "sign the agent in with this auth method first (ACP authenticate: one of the methods it advertises)")
	system := flag.String("system", "", "instructions for the agent, added to its own (ACP's session systemPrompt, append mode)")
	systemFile := flag.String("system-file", "", "the same, read from a file")
	flag.Parse()
	dir, err := filepath.Abs(*cwd) // ACP wants an absolute cwd
	if err != nil {
		return err
	}
	if flag.NArg() == 0 {
		return fmt.Errorf("give an ACP agent's command: harness-ui [flags] -- <command> [args] (README lists the harnesses')")
	}
	if !strings.HasPrefix(*aguiPath, "/") {
		return fmt.Errorf("-agui %q: a path starting with /", *aguiPath)
	}
	opts := options(dir, mcpServers, *app, *local)
	opts.TerminalLogin = func(ctx context.Context, m acp.AuthMethodTerminalInline) *exec.Cmd {
		args := flag.Args() // the agent's own command, with the method's args and env (ACP)
		cmd := exec.CommandContext(ctx, args[0], append(args[1:], m.Args...)...)
		cmd.Env = os.Environ()
		for k, v := range m.Env {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
		// Stopped, it takes the processes it started with it (Claude's login runs its own binary).
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
		return cmd
	}
	if opts.SystemPrompt, err = systemPrompt(*system, *systemFile); err != nil {
		return err
	}
	var a *agent.Agent
	if open := servers(served, os.Getenv("MCP_SERVE_TOKEN")); open != nil {
		opts.Open = func(ctx context.Context, id string) (agent.Session, error) {
			if !a.Initialized().AgentCapabilities.McpCapabilities.Acp { // it couldn't reach them
				return agent.Session{}, nil
			}
			return open(ctx, id)
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer stop()
	cmd := exec.Command(flag.Arg(0), flag.Args()[1:]...)
	cmd.Stderr = os.Stderr
	process, err := agent.Start(ctx, cmd, opts)
	if err != nil {
		return err
	}
	defer process.Close()
	a = process.Agent
	if *auth != "" {
		if _, err := a.Conn().Authenticate(ctx, acp.AuthenticateRequest{MethodId: acp.AuthMethodId(*auth)}); err != nil {
			return err
		}
	}

	resolve := func(*http.Request) (*agent.Agent, error) { return a, nil }
	api := http.NewServeMux()
	api.Handle("/", server.Handler(resolve, server.Threads{}))
	api.HandleFunc("GET /health", func(http.ResponseWriter, *http.Request) {})
	mux := http.NewServeMux()
	mux.Handle("/agent/", http.StripPrefix("/agent", api)) // where the UI looks for its agent
	mux.Handle("/", web.Handler())
	if _, err := fs.Stat(web.Dist(), "index.html"); err != nil {
		log.Print("the UI is not built in (make build); the agent's routes are under /agent")
	}
	host := *addr
	if strings.HasPrefix(host, ":") {
		host = "localhost" + host
	}
	log.Printf("harness-ui on http://%s: %v", host, flag.Args())
	// The plain AG-UI endpoint for any AG-UI client, matched before the routes so that any path works
	// (/ too, LangGraph's default): a POST to exactly that path.
	// MCP app views load in basic-host's sandbox proxy page at sandbox.<this host>: an origin of its
	// own, all MCP Apps asks of it, on this one server; the UI derives its address.
	agui, views := server.AGUI(resolve), sandbox.Handler()
	srv := &http.Server{Addr: *addr, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.Host, "sandbox.") {
			views.ServeHTTP(w, r)
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == *aguiPath {
			agui.ServeHTTP(w, r)
			return
		}
		mux.ServeHTTP(w, r)
	})}
	defer srv.Close()
	failed := make(chan error, 1)
	go func() { failed <- srv.ListenAndServe() }()
	select {
	case <-ctx.Done():
		return nil
	case <-a.Done():
		return fmt.Errorf("agent exited")
	case err := <-failed:
		return err
	}
}
