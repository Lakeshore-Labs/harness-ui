package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/Lakeshore-Labs/databox"
	"github.com/Lakeshore-Labs/databox/filestore"
	"github.com/Lakeshore-Labs/databox/sample"
	"github.com/Lakeshore-Labs/databox/store"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// Choosing a person at /choose names them in a cookie, with no password, and goes back to the page the chooser was
// shown for; with it they reach /me, /storage/ and the agent's routes, and of the threads only their own.
func TestChoosingAPersonLetsThemIn(t *testing.T) {
	h, _ := desktopHost(t)
	h.owners["mine"], h.owners["sams"] = "maya", "sam"
	mux := http.NewServeMux()
	h.routes(mux, agentStub)
	srv := httptest.NewServer(h.chosen(mux))
	defer srv.Close()
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

	resp, err := client.PostForm(srv.URL+"/choose", url.Values{"person": {"maya"}, "then": {"/desktop/"}})
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	var chosen *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == "person" {
			chosen = c
		}
	}
	if resp.StatusCode != http.StatusSeeOther || resp.Header.Get("Location") != "/desktop/" || chosen == nil || chosen.Value != "maya" || !chosen.HttpOnly {
		t.Fatalf("POST /choose: %d, to %q, cookie %+v", resp.StatusCode, resp.Header.Get("Location"), chosen)
	}
	do := func(method, path string) (int, string) {
		t.Helper()
		req, _ := http.NewRequest(method, srv.URL+path, nil)
		req.Header.Set("Depth", "1")
		req.AddCookie(chosen)
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}
	code, body := do("GET", "/me")
	var me struct{ Name, Desktop string }
	if err := json.Unmarshal([]byte(body), &me); code != http.StatusOK || err != nil || me.Name != "maya" || me.Desktop != "/Home/Desktop" {
		t.Errorf("/me: %d %q", code, body)
	}
	if code, body := do("PROPFIND", "/storage/dav/"); code != http.StatusMultiStatus || !strings.Contains(body, "<D:href>/storage/dav/Home/</D:href>") {
		t.Errorf("PROPFIND /storage/dav/: %d %s", code, body)
	}
	if code, body := do("GET", "/agent/threads/mine/state"); code != http.StatusOK || body != "agent /threads/mine/state" {
		t.Errorf("her own thread: %d %q", code, body)
	}
	if code, body := do("GET", "/agent/threads/sams/state"); code != http.StatusNotFound {
		t.Errorf("Sam's thread, as Maya: %d %q", code, body)
	}

	// Of every thread, the list is hers; a thread she makes is hers.
	maya, _ := find("maya")
	ctx := context.WithValue(context.Background(), personKey{}, maya)
	threads := h.threads(func(context.Context) ([]agent.Summary, error) {
		return []agent.Summary{{ID: "mine"}, {ID: "sams"}, {ID: "no one's"}}, nil
	})
	if list, err := threads.List(ctx); err != nil || len(list) != 1 || list[0].ID != "mine" {
		t.Errorf("her threads: %+v %v", list, err)
	}
	if err := threads.Created(ctx, "new"); err != nil || h.owner("new") != "maya" {
		t.Errorf("a thread she made is %q's: %v", h.owner("new"), err)
	}
}

// A request that names no one, or no sample person, is answered 401 by the agent's routes, /storage/, /me and the
// terminal, and is shown the chooser, the three people, in place of a page; choosing no sample person chooses no one.
func TestNoPersonIsAskedWhoTheyAre(t *testing.T) {
	h, _ := desktopHost(t)
	h.owners["mine"] = "maya"
	for _, person := range []string{"", "mallory"} {
		do := serveAs(t, h, person)
		for _, path := range []string{"/agent/threads", "/agent/threads/mine/state", "/storage/dav/", "/storage/api/storages", "/me", "/voice/speech", "/computer/terminal"} {
			if code, body := do("GET", path, ""); code != http.StatusUnauthorized || strings.Contains(body, "agent") {
				t.Errorf("GET %s as %q: %d %q", path, person, code, body)
			}
		}
		for _, path := range []string{"/desktop/", "/", "/choose"} {
			code, body := do("GET", path, "")
			if code != http.StatusOK || !strings.Contains(body, "Choose who you are") {
				t.Errorf("GET %s as %q: %d, not the chooser", path, person, code)
			}
			for _, p := range sample.People {
				if !strings.Contains(body, p.Name) || !strings.Contains(body, `value="`+p.ID+`"`) {
					t.Errorf("GET %s as %q: the chooser has no %s", path, person, p.Name)
				}
			}
		}
	}
	srv := httptest.NewServer(h.chosen(http.NotFoundHandler()))
	defer srv.Close()
	resp, err := http.PostForm(srv.URL+"/choose", url.Values{"person": {"mallory"}})
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if len(resp.Cookies()) != 0 {
		t.Errorf("choosing no sample person set %+v", resp.Cookies())
	}
}

// samplesHost is a host whose storages are the sample ones, on the sample servers started for the test and added
// through its library as the host adds them, with the sample homes written.
func samplesHost(t *testing.T) *host {
	t.Helper()
	data := t.TempDir()
	st, err := filestore.Open(filepath.Join(data, "storage", "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	h := newHost(nil, st, filepath.Join(data, "homes"))
	s, err := sample.Start(filepath.Join(data, "sample-archive"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	if h.files, err = databox.New(databox.Options{Store: st, CacheDir: filepath.Join(data, "storage"), Prefix: "/storage", Connect: h.connect, Allow: s.Addrs()}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { h.files.Close() })
	if err := h.homesStorage(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := h.writeHomes(); err != nil {
		t.Fatal(err)
	}
	if err := h.renewSamples(context.Background(), s); err != nil {
		t.Fatal(err)
	}
	return h
}

// Each start's sample servers are new, so the storages an earlier start added reach nothing: a start removes every
// storage but the homes before it adds the sample's, and two starts leave the homes storage and the sample's four.
func TestAStartLeavesTheHomesAndTheSampleStoragesAlone(t *testing.T) {
	data := t.TempDir()
	start := func() *host {
		storage := filepath.Join(data, "storage")
		st, err := filestore.Open(filepath.Join(storage, "settings.json"))
		if err != nil {
			t.Fatal(err)
		}
		h := newHost(nil, st, filepath.Join(data, "homes"))
		s, err := sample.Start(filepath.Join(data, "sample-archive"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(s.Close)
		if h.files, err = databox.New(databox.Options{Store: st, CacheDir: storage, Prefix: "/storage", Connect: h.connect, Allow: s.Addrs()}); err != nil {
			t.Fatal(err)
		}
		if err := h.homesStorage(context.Background()); err != nil {
			t.Fatal(err)
		}
		if err := h.renewSamples(context.Background(), s); err != nil {
			t.Fatal(err)
		}
		return h
	}
	first := start()
	homes := first.homesID
	if err := first.files.Close(); err != nil {
		t.Fatal(err)
	}
	h := start()
	defer h.files.Close()
	rs, err := h.records.Records()
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, r := range rs {
		names = append(names, r.Name)
	}
	slices.Sort(names)
	if want := []string{"Archive", "Client work", "Company documents", "Homes", "Maya's files"}; !slices.Equal(names, want) {
		t.Errorf("after two starts the storages are %q, not %q", names, want)
	}
	if h.homesID != homes || !slices.ContainsFunc(rs, func(r store.Record) bool { return r.ID == homes }) {
		t.Errorf("the homes storage is %s, not %s", h.homesID, homes)
	}
}

// With no sign-in, the host listens on this machine alone: an address that is not loopback is refused.
func TestTheHostListensOnThisMachineAlone(t *testing.T) {
	for _, addr := range []string{":8100", "0.0.0.0:8100", "[::]:8100", "192.168.1.20:8100", "example.com:8100", "8100"} {
		if err := listenAddr(addr); err == nil {
			t.Errorf("%q is not refused", addr)
		}
	}
	for _, addr := range []string{"127.0.0.1:8100", "localhost:8100", "[::1]:8100", "127.0.0.1:0"} {
		if err := listenAddr(addr); err != nil {
			t.Errorf("%q is refused: %v", addr, err)
		}
	}
}

// Each person sees their Home, their own sample storage and the shared ones, and not another person's: Maya sees
// Maya's files and not Client work, Sam the other way round. Her Home has the sample home files.
func TestAPersonSeesTheirOwnAndTheSharedStorages(t *testing.T) {
	h := samplesHost(t)
	mounts := func(id string) []string {
		p, _ := find(id)
		ns, err := h.namespace(p)
		if err != nil {
			t.Fatal(err)
		}
		var names []string
		for _, m := range ns.Mounts {
			names = append(names, m.Name)
		}
		return names
	}
	if got, want := mounts("maya"), []string{"Home", "Company documents", "Archive", "Maya's files"}; !slices.Equal(got, want) {
		t.Errorf("Maya's mounts: %q, not %q", got, want)
	}
	if got, want := mounts("sam"), []string{"Home", "Company documents", "Archive", "Client work"}; !slices.Equal(got, want) {
		t.Errorf("Sam's mounts: %q, not %q", got, want)
	}
	if got, want := mounts("daniel"), []string{"Home", "Company documents", "Archive"}; !slices.Equal(got, want) {
		t.Errorf("Daniel's mounts: %q, not %q", got, want)
	}

	maya, sam := serveAs(t, h, "maya"), serveAs(t, h, "sam")
	for path, want := range map[string]string{
		"/storage/dav/Maya%27s%20files/":                     "Salary%20benchmarks%202026.csv",
		"/storage/dav/Company%20documents/Finance/Invoices/": "INV-",
		"/storage/dav/Home/":                                 "Welcome.md",
		"/storage/dav/Home/scripts/":                         "summarize_revenue.py",
	} {
		if code, body := maya("PROPFIND", path, "1"); code != http.StatusMultiStatus || !strings.Contains(body, want) {
			t.Errorf("PROPFIND %s as Maya: %d, no %s:\n%s", path, code, want, body)
		}
	}
	if code, body := sam("PROPFIND", "/storage/dav/Client%20work/", "1"); code != http.StatusMultiStatus || !strings.Contains(body, "Kestrel%20Outdoor") {
		t.Errorf("Client work as Sam: %d %s", code, body)
	}
	if code, _ := maya("PROPFIND", "/storage/dav/Client%20work/", "1"); code != http.StatusNotFound {
		t.Errorf("Client work as Maya: %d", code)
	}
	if code, _ := sam("PROPFIND", "/storage/dav/Maya%27s%20files/", "1"); code != http.StatusNotFound {
		t.Errorf("Maya's files as Sam: %d", code)
	}
}
