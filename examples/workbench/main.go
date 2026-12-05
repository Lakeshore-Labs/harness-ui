// Command workbench serves four local ACP harnesses in one browser workspace.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/examples/internal/adapters"
	"github.com/Lakeshore-Labs/harness-ui/server"
)

type connection struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	URL    string `json:"url"`
	Status string `json:"status"`
	Error  string `json:"error,omitempty"`
}

type harness struct {
	mu        sync.Mutex
	info      connection
	adapter   adapters.Adapter
	directory string
	agent     *agent.Agent
}

func (h *harness) snapshot() connection {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.info
}

func (h *harness) resolve(*http.Request) (*agent.Agent, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.agent == nil {
		return nil, fmt.Errorf("%s is %s", h.info.Name, h.info.Status)
	}
	return h.agent, nil
}

func (h *harness) launch(ctx context.Context, workers *sync.WaitGroup) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if ctx.Err() != nil || h.info.Status == "starting" || h.info.Status == "ready" {
		return
	}
	h.info.Status, h.info.Error = "starting", ""
	workers.Go(func() {
		err := h.run(ctx)
		h.mu.Lock()
		defer h.mu.Unlock()
		h.agent = nil
		h.info.Status = "unavailable"
		if err != nil {
			h.info.Error = err.Error()
		} else {
			h.info.Error = "The adapter exited."
		}
	})
}

func (h *harness) run(ctx context.Context) error {
	if err := os.MkdirAll(h.directory, 0700); err != nil {
		return err
	}
	process, err := h.adapter.Start(ctx, h.directory, agent.Options{})
	if err != nil {
		return err
	}
	h.mu.Lock()
	h.agent, h.info.Status = process.Agent, "ready"
	h.mu.Unlock()
	return process.Wait()
}

func listenLocal(address string) (net.Listener, error) {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	if !net.ParseIP(host).IsLoopback() {
		return nil, fmt.Errorf("use a loopback IP address, such as 127.0.0.1:8124")
	}
	return net.Listen("tcp", address)
}

// Separate ports keep four sets of streaming requests within browser HTTP/1.1 connection limits.
func agentOrigin(host, origin string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != host || r.Header.Get("Origin") != origin {
			http.Error(w, "Use the workbench page to reach this harness.", http.StatusForbidden)
			return
		}
		w.Header().Set("Access-Control-Allow-Origin", origin)
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Accept, Content-Type, Cache-Control")
			w.Header().Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func serve(ctx context.Context, addr, root, assets string) error {
	if _, err := os.Stat(filepath.Join(assets, "index.html")); err != nil {
		return fmt.Errorf("build the page with pnpm --filter harness-workbench build: %w", err)
	}
	root, err := filepath.Abs(root)
	if err != nil {
		return err
	}
	ui, err := listenLocal(addr)
	if err != nil {
		return err
	}
	defer ui.Close()
	origin := "http://" + ui.Addr().String()
	catalog := adapters.All()
	harnesses := make([]*harness, 0, len(catalog))
	ctx, cancel := context.WithCancel(ctx)
	var workers sync.WaitGroup
	var servers []*http.Server
	defer func() {
		cancel()
		for _, s := range servers {
			s.Close()
		}
		workers.Wait()
	}()
	failed := make(chan error, len(catalog)+1)
	start := func(l net.Listener, handler http.Handler) {
		s := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
		servers = append(servers, s)
		go func() { failed <- s.Serve(l) }()
	}
	host, _, _ := net.SplitHostPort(ui.Addr().String())
	for _, a := range catalog {
		h := &harness{info: connection{ID: a.ID, Name: a.Name}, adapter: a}
		harnesses = append(harnesses, h)
		l, err := listenLocal(net.JoinHostPort(host, "0"))
		if err != nil {
			return err
		}
		h.directory = filepath.Join(root, h.info.ID)
		h.info.URL = "http://" + l.Addr().String()
		api := http.NewServeMux()
		api.HandleFunc("POST /connect", func(w http.ResponseWriter, _ *http.Request) {
			h.launch(ctx, &workers)
			w.WriteHeader(http.StatusAccepted)
		})
		api.Handle("/", server.Handler(h.resolve, server.Threads{}))
		start(l, agentOrigin(l.Addr().String(), origin, api))
		h.launch(ctx, &workers)
	}
	page := http.NewServeMux()
	page.HandleFunc("GET /api/harnesses", func(w http.ResponseWriter, _ *http.Request) {
		list := make([]connection, 0, len(harnesses))
		for _, h := range harnesses {
			list = append(list, h.snapshot())
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(list)
	})
	page.Handle("/", http.FileServer(http.Dir(assets)))
	start(ui, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != ui.Addr().String() {
			http.Error(w, "Unknown host", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Security-Policy", "frame-ancestors 'none'")
		page.ServeHTTP(w, r)
	}))
	log.Printf("Workbench: %s", origin)
	select {
	case <-ctx.Done():
		return nil
	case err := <-failed:
		return err
	}
}

func main() {
	home, err := os.UserHomeDir()
	if err != nil {
		log.Fatal(err)
	}
	addr := flag.String("addr", "127.0.0.1:8124", "loopback IP address and port for the page")
	root := flag.String("workspace", filepath.Join(home, ".harness-ui", "workbench"), "parent directory for the four harness working directories")
	assets := flag.String("assets", "examples/workbench/page/dist", "built workbench page")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := serve(ctx, *addr, *root, *assets); err != nil {
		log.Fatal(err)
	}
}
