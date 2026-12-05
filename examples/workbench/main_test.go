package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/Lakeshore-Labs/harness-ui/examples/internal/adapters"
)

func TestAgentRequestsBelongToWorkbench(t *testing.T) {
	const ui = "http://127.0.0.1:8101"
	const api = "127.0.0.1:58111"
	handler := agentOrigin(api, ui, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusAccepted)
	}))
	for _, tt := range []struct {
		method, host, origin string
		want                 int
	}{
		{"POST", api, ui, 202},
		{"OPTIONS", api, ui, 204},
		{"POST", api, "http://127.0.0.1:9999", 403},
		{"GET", api, "", 403},
		{"POST", "unknown.example", ui, 403},
	} {
		r := httptest.NewRequest(tt.method, "http://"+tt.host+"/threads", nil)
		r.Header.Set("Origin", tt.origin)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != tt.want {
			t.Errorf("%s %s from %q: got %d, want %d", tt.method, tt.host, tt.origin, w.Code, tt.want)
		}
		if tt.want < 300 && w.Header().Get("Access-Control-Allow-Origin") != ui {
			t.Error("missing workbench CORS origin")
		}
	}
}

func TestLocalListenerRefusesPublicAddresses(t *testing.T) {
	for _, addr := range []string{":0", "0.0.0.0:0", "[::]:0"} {
		l, err := listenLocal(addr)
		if err == nil {
			l.Close()
			t.Errorf("accepted %s", addr)
		}
	}
	l, err := listenLocal("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	l.Close()
}

func TestInitializationFailureMarksHarnessUnavailable(t *testing.T) {
	root := t.TempDir()
	h := harness{directory: root, adapter: adapters.Adapter{Command: []string{"/bin/sh", "-c", `read -r req; exit 1`}}}
	var workers sync.WaitGroup
	h.launch(t.Context(), &workers)
	workers.Wait()
	if info := h.snapshot(); info.Status != "unavailable" || info.Error == "" {
		t.Fatalf("after a failed handshake: %+v", info)
	}
}

func TestShutdownStopsAdapterAndChildDuringInitialization(t *testing.T) {
	root := t.TempDir()
	files := map[string]string{
		"index.html":       "workbench",
		"claude-agent-acp": "#!/bin/sh\n/bin/sleep 60 &\necho \"$$ $!\" > pids\nwait\n",
	}
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", root)
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	done := make(chan error, 1)
	go func() { done <- serve(ctx, "127.0.0.1:0", root, root) }()

	var adapter, child int
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		b, _ := os.ReadFile(filepath.Join(root, "claude", "pids"))
		if n, _ := fmt.Sscan(string(b), &adapter, &child); n == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if adapter <= 0 || child <= 0 {
		t.Fatal("adapter did not start its child")
	}
	stop()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		_ = syscall.Kill(child, syscall.SIGKILL)
		t.Fatal("workbench did not stop")
	}
	for _, pid := range []int{adapter, child} {
		// A reparented descendant can briefly be a zombie until its new parent reaps it.
		out, err := exec.Command("/bin/ps", "-o", "stat=", "-p", strconv.Itoa(pid)).Output()
		if err == nil && !strings.HasPrefix(strings.TrimSpace(string(out)), "Z") {
			_ = syscall.Kill(pid, syscall.SIGKILL)
			t.Errorf("process %d still running after shutdown: %s", pid, out)
		}
	}
}
