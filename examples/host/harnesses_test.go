package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// Finding the adapter and loading its logo must not run any command. Only the chosen chat connects.
func TestDiscoverAndChooseHarness(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	script := `#!/bin/sh
echo "${0##*/}" >> launches
while IFS= read -r msg; do
  echo "$msg" >> requests
  id=$(echo "$msg" | /usr/bin/sed -E 's/.*"id": *([0-9]+).*/\1/')
  echo '{"jsonrpc":"2.0","id":'"$id"',"result":{"protocolVersion":1,"agentCapabilities":{},"authMethods":[]}}'
done
`
	for _, name := range []string{"codex-acp", "openma-pi-acp"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	mux := http.NewServeMux()
	stop := localHarnesses(ctx, mux, dir, agent.Options{}, false)
	t.Cleanup(stop)
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest("GET", "http://localhost"+path, nil)
		// Leaving the picker while it connects must not tear down the shared adapter.
		reqCtx, abort := context.WithCancel(req.Context())
		abort()
		mux.ServeHTTP(w, req.WithContext(reqCtx))
		return w
	}
	var list []choice
	if err := json.Unmarshal(get("/agent/harnesses").Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list) != 4 {
		t.Fatalf("choices: %+v", list)
	}
	for _, c := range list {
		if c.Available != (c.ID == "codex" || c.ID == "pi") || get(c.Logo).Code != 200 {
			t.Fatalf("choice: %+v", c)
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "launches")); !os.IsNotExist(err) {
		t.Fatal("discovery launched an adapter")
	}
	for range 2 {
		if w := get("/agent/local/codex/capabilities"); w.Code != 200 {
			t.Fatalf("capabilities: %d %s", w.Code, w.Body)
		}
	}
	b, err := os.ReadFile(filepath.Join(dir, "launches"))
	if err != nil || string(b) != "codex-acp\n" {
		t.Fatalf("launches %q: %v", b, err)
	}
	b, err = os.ReadFile(filepath.Join(dir, "requests"))
	if err != nil || strings.Contains(string(b), "session/new") {
		t.Fatalf("requests %q: %v", b, err)
	}
}
