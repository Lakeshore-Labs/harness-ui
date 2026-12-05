package main

import (
	"context"
	"embed"
	"encoding/json"
	"net"
	"net/http"
	"net/url"
	osexec "os/exec"
	"sort"
	"strings"
	"sync"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/examples/internal/adapters"
	"github.com/Lakeshore-Labs/harness-ui/server"
)

//go:embed assets/logos/*.svg assets/logos/harness-ui.png
var logos embed.FS

type choice struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Command   string `json:"command,omitempty"`
	Available bool   `json:"available"`
	URL       string `json:"url"`
	Logo      string `json:"logo"`
}

func localHarnesses(ctx context.Context, mux *http.ServeMux, dir string, opts agent.Options, embedded bool) func() {
	// Startup and shutdown share this lock so every started child is reaped before shutdown returns.
	var launches sync.RWMutex
	var children sync.WaitGroup
	lifetime, cancel := context.WithCancel(ctx)
	catalog := adapters.All()
	// The main chat lists Codex first; the workbench uses the catalog order for its panes.
	sort.SliceStable(catalog, func(i, j int) bool { return catalog[i].ID == "codex" && catalog[j].ID != "codex" })
	mux.Handle("GET /assets/logos/", http.FileServerFS(logos))
	mux.HandleFunc("GET /agent/harnesses", func(w http.ResponseWriter, _ *http.Request) {
		var choices []choice
		for _, a := range catalog {
			_, err := osexec.LookPath(a.Command[0])
			choices = append(choices, choice{a.ID, a.Name, strings.Join(a.Command, " "), err == nil, "/agent/local/" + a.ID, "/assets/logos/" + a.ID + ".svg"})
		}
		if embedded {
			choices = append(choices, choice{"durable", "Pi Durable", "", true, "/agent", "/assets/logos/pi.svg"})
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		json.NewEncoder(w).Encode(choices)
	})
	for _, a := range catalog {
		var mu sync.Mutex
		var running *agent.Agent
		resolve := func(r *http.Request) (*agent.Agent, error) {
			hostURL := url.URL{Host: r.Host}
			hostname := hostURL.Hostname()
			if hostname != "localhost" && !net.ParseIP(hostname).IsLoopback() {
				return nil, server.ErrForbidden
			}
			mu.Lock()
			defer mu.Unlock()
			if running != nil {
				select {
				case <-running.Done():
				default:
					return running, nil
				}
			}
			launches.RLock()
			defer launches.RUnlock()
			if err := lifetime.Err(); err != nil {
				return nil, err
			}
			process, err := a.Start(lifetime, dir, opts)
			if err != nil {
				return nil, err
			}
			running = process.Agent
			children.Go(func() { _ = process.Wait() })
			return running, nil
		}
		prefix := "/agent/local/" + a.ID
		mux.Handle(prefix+"/", sameOrigin(http.StripPrefix(prefix, server.Handler(resolve, server.Threads{}))))
	}
	return func() {
		cancel()
		launches.Lock()
		defer launches.Unlock()
		children.Wait()
	}
}
