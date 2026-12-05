// memory serves the chat UI for one ACP agent and gives it memory across sessions, with
// github.com/Lakeshore-Labs/acp-memory: every session in the working directory is recorded, and a
// later one can search what an earlier one said and reopen it. Run it again on the same journal
// with another harness, and that one recalls what the first was told.
//
//	memory [-addr :8130] [-cwd dir] [-db journal.sqlite] -- <acp agent command> [args]
//
// The bridge is unchanged. The host owns the agent's stream, so it wraps the stream to record it
// (memory.Tap), and it owns the session's MCP servers, so it serves the memory tools as one
// (agent.Options.Open).
package main

import (
	"context"
	"flag"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	memory "github.com/Lakeshore-Labs/acp-memory"
	"github.com/Lakeshore-Labs/acp-memory/sqlite"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/apps/web"
	"github.com/Lakeshore-Labs/harness-ui/server"
)

// remember starts the bridge on an agent's stream with memory in journal: what crosses the stream
// is recorded as it passes, and each session that opens is given the memory tools of dir, served
// over ACP (MCP-over-ACP), when the agent can reach a server that way. The returned function
// writes what is still being streamed, for when the agent is gone.
func remember(ctx context.Context, journal memory.Journal, dir string, stream io.ReadWriter, opts agent.Options) (*agent.Agent, func() error, error) {
	tap := &memory.Tap{Journal: journal}
	var a *agent.Agent
	opts.Cwd = dir
	opts.Open = func(ctx context.Context, _ string) (agent.Session, error) {
		if !a.Initialized().AgentCapabilities.McpCapabilities.Acp {
			return agent.Session{}, nil
		}
		client, served := mcp.NewInMemoryTransports()
		if _, err := memory.NewServer(journal, dir).Connect(ctx, served, nil); err != nil {
			return agent.Session{}, err
		}
		session, err := mcp.NewClient(&mcp.Implementation{Name: "harness-ui", Version: "dev"}, nil).Connect(ctx, client, nil)
		if err != nil {
			return agent.Session{}, err
		}
		return agent.Session{Servers: map[string]*mcp.ClientSession{"memory": session}}, nil
	}
	a, err := agent.New(ctx, struct {
		io.Reader
		io.Writer
	}{tap.FromAgent(stream), tap.ToAgent(stream)}, opts)
	if err != nil {
		tap.Close()
		return nil, nil, err
	}
	return a, tap.Close, nil
}

func main() {
	addr := flag.String("addr", ":8130", "listen address")
	cwd := flag.String("cwd", ".", "agent working directory: its sessions share memory")
	db := flag.String("db", "memory.sqlite", "the journal's SQLite file")
	flag.Parse()
	if flag.NArg() == 0 {
		log.Fatal("give an ACP agent's command: memory [flags] -- <command> [args]")
	}
	dir, err := filepath.Abs(*cwd) // ACP wants an absolute cwd
	if err != nil {
		log.Fatal(err)
	}
	journal, err := sqlite.Open(*db)
	if err != nil {
		log.Fatal(err)
	}
	cmd := exec.Command(flag.Arg(0), flag.Args()[1:]...)
	cmd.Stderr = os.Stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		log.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		log.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		log.Fatal(err)
	}
	a, flush, err := remember(context.Background(), journal, dir, struct {
		io.Reader
		io.Writer
	}{stdout, stdin}, agent.Options{})
	if err != nil {
		log.Fatal(err)
	}
	if !a.Initialized().AgentCapabilities.McpCapabilities.Acp {
		log.Print("the agent takes no MCP servers over ACP: its sessions are recorded, and have no memory tools")
	}
	go func() {
		<-a.Done()
		flush()
		journal.Close()
		log.Fatal("agent exited")
	}()

	resolve := func(*http.Request) (*agent.Agent, error) { return a, nil }
	mux := http.NewServeMux()
	mux.Handle("/agent/", http.StripPrefix("/agent", server.Handler(resolve, server.Threads{}))) // where the UI looks for its agent
	mux.Handle("/", web.Handler())
	agui := server.AGUI(resolve) // plain AG-UI, for any AG-UI client: POST /agent
	host := *addr
	if strings.HasPrefix(host, ":") {
		host = "localhost" + host
	}
	log.Printf("memory on http://%s: %v, remembering %s in %s", host, flag.Args(), dir, *db)
	log.Fatal(http.ListenAndServe(*addr, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/agent" {
			agui.ServeHTTP(w, r)
			return
		}
		mux.ServeHTTP(w, r)
	})))
}
