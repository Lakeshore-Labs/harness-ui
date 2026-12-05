package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/Lakeshore-Labs/computer"
	"github.com/Lakeshore-Labs/computer/wasm"
	"github.com/Lakeshore-Labs/databox"
	"github.com/Lakeshore-Labs/databox/filestore"
	"github.com/Lakeshore-Labs/databox/store"
	"github.com/Lakeshore-Labs/gbash"
)

// A person's computer has the extra commands, curl that never reaches a private address (this host,
// its network) even when -curl lists it, and python3 (the computer module's own).
func TestPersonComputer(t *testing.T) {
	py, err := computer.EmbeddedPython(context.Background(), wasm.Program{MaxRuns: 2, CacheDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	local := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("reached")) }))
	defer local.Close()
	// Even when listed, a loopback address stays out of reach.
	h, _ := desktopHost(t)
	h.curl = []string{local.URL + "/"}
	cfg, err := h.computer(context.Background(), "s", py)
	if err != nil {
		t.Fatal(err)
	}
	c, err := computer.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	run := func(script string) *gbash.ExecutionResult {
		t.Helper()
		res, err := c.Exec(context.Background(), &gbash.ExecutionRequest{Script: script})
		if err != nil {
			t.Fatal(err)
		}
		return res
	}

	if res := run("curl -s " + local.URL); res.ExitCode == 0 || strings.Contains(res.Stdout, "reached") {
		t.Errorf("curl reached a loopback address: exit %d, %q", res.ExitCode, res.Stdout)
	}
	if res := run("command -v pdftotext"); res.ExitCode != 0 {
		t.Errorf("no pdftotext: exit %d %s", res.ExitCode, res.Stderr)
	}
	// Charts and images are Python's: matplotlib and Pillow, which the computer module carries.
	if res := run(`python3 -c 'import matplotlib, PIL; print(6*7)'`); strings.TrimSpace(res.Stdout) != "42" {
		t.Errorf("python3: exit %d, %q %q", res.ExitCode, res.Stdout, res.Stderr)
	}
}

// A session's Environment is its computer: commands run in the person's home, and closing it (as the engine does
// with the session) frees it.
func TestSessionEnvironment(t *testing.T) {
	h, _ := desktopHost(t)
	env, err := h.environment(nil)(context.Background(), "s")
	if err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	if code, err := env.Run(context.Background(), "pwd", "/home/maya", nil, false, &out, &out); err != nil || code != 0 || strings.TrimSpace(out.String()) != "/home/maya" {
		t.Errorf("pwd: %d, %v, %q", code, err, out.String())
	}
	if err := env.(io.Closer).Close(); err != nil {
		t.Errorf("close: %v", err)
	}
}

// A storage is a folder of ~/files in a person's computer: a file in the storage is read there, and a
// file written there is in the storage.
func TestAStorageIsAFolderOfTheComputer(t *testing.T) {
	bucket := t.TempDir() // a folder of this machine stands for a bucket
	if err := os.WriteFile(filepath.Join(bucket, "kept.txt"), []byte("kept"), 0o600); err != nil {
		t.Fatal(err)
	}
	data := t.TempDir()
	st, err := filestore.Open(filepath.Join(data, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	lib, err := databox.New(databox.Options{Store: st, CacheDir: data, Prefix: "/storage"})
	if err != nil {
		t.Fatal(err)
	}
	reports, err := lib.Create(context.Background(), store.Record{Name: "Reports", Type: "local", Root: bucket}, nil)
	if err != nil {
		t.Fatal(err)
	}
	// A second storage whose folder cannot be made (a file of its name is in the home) is left out;
	// the computer is still made.
	taken, err := lib.Create(context.Background(), store.Record{Name: "Taken", Type: "local", Root: t.TempDir()}, nil)
	if err != nil {
		t.Fatal(err)
	}
	homes := t.TempDir()
	if err := os.MkdirAll(filepath.Join(homes, "maya", "files"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(homes, "maya", "files", "Taken"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	h := newHost(lib, st, homes)
	h.own(reports.ID, "")
	h.own(taken.ID, "")
	if err := h.homesStorage(context.Background()); err != nil {
		t.Fatal(err)
	}
	cfg, err := h.computer(context.Background(), "s", nil)
	if err != nil {
		t.Fatal(err)
	}
	c, err := computer.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	res, err := c.Exec(context.Background(), &gbash.ExecutionRequest{Script: "cat ~/files/Reports/kept.txt && echo made > ~/files/Reports/made.txt"})
	if err != nil || res.ExitCode != 0 || res.Stdout != "kept" {
		t.Fatalf("in the computer: %v, exit %d, %q %q", err, res.ExitCode, res.Stdout, res.Stderr)
	}
	c.Close()
	if err := lib.Close(); err != nil { // waits for what the computer saved to be sent
		t.Fatal(err)
	}
	if b, err := os.ReadFile(filepath.Join(bucket, "made.txt")); err != nil || string(b) != "made\n" {
		t.Errorf("the storage holds %q %v", b, err)
	}
}

// desktopHost is a host of the sample people, with a storage of each name given (a folder of this machine), everyone's,
// serving its routes; do sends a request as Maya and answers its status and body.
func desktopHost(t *testing.T, storages ...string) (h *host, do func(method, path, depth string) (int, string)) {
	t.Helper()
	data := t.TempDir()
	st, err := filestore.Open(filepath.Join(data, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	lib, err := databox.New(databox.Options{Store: st, CacheDir: data, Prefix: "/storage"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { lib.Close() })
	h = newHost(lib, st, filepath.Join(t.TempDir(), "homes"))
	for _, name := range storages {
		r, err := lib.Create(context.Background(), store.Record{Name: name, Type: "local", Root: t.TempDir()}, nil)
		if err != nil {
			t.Fatal(err)
		}
		h.own(r.ID, "")
	}
	if err := h.homesStorage(context.Background()); err != nil {
		t.Fatal(err)
	}
	return h, serve(t, h)
}

// newHost is a host with the homes folder homes, whose session "s" is Maya's.
func newHost(lib *databox.Storages, st *filestore.File, homes string) *host {
	return &host{owners: map[string]string{"s": "maya"}, storages: map[string]string{}, fakes: map[string]bool{}, files: lib, records: st, homes: homes}
}

// serve serves the host's routes; the function it answers sends a request as Maya and answers its status and body.
func serve(t *testing.T, h *host) func(method, path, depth string) (int, string) {
	t.Helper()
	return serveAs(t, h, "maya")
}

// agentStub stands for the agent's routes (server.Handler): it answers "agent" and the path it was asked.
var agentStub = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "agent "+r.URL.Path) })

// serveAs serves the host's routes, with agentStub as the agent's; the function it answers sends a request as the
// person of the id given ("" for no one) and answers its status and body.
func serveAs(t *testing.T, h *host, person string) func(method, path, depth string) (int, string) {
	t.Helper()
	mux := http.NewServeMux()
	h.routes(mux, agentStub)
	srv := httptest.NewServer(h.chosen(mux))
	t.Cleanup(srv.Close)
	return func(method, path, depth string) (int, string) {
		t.Helper()
		req, _ := http.NewRequest(method, srv.URL+path, nil)
		if depth != "" {
			req.Header.Set("Depth", depth)
		}
		if person != "" {
			req.AddCookie(&http.Cookie{Name: "person", Value: person})
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}
}

// A file the person's computer writes in ~/Desktop is in the folder /me names as their desktop, which they list over
// WebDAV at /storage/dav/: the home is the mount Home of their namespace.
func TestTheDesktopIsTheHomesDesktopFolder(t *testing.T) {
	h, do := desktopHost(t)
	cfg, err := h.computer(context.Background(), "s", nil)
	if err != nil {
		t.Fatal(err)
	}
	c, err := computer.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if res, err := c.Exec(context.Background(), &gbash.ExecutionRequest{Script: "echo hi > ~/Desktop/x"}); err != nil || res.ExitCode != 0 {
		t.Fatalf("in the computer: %v %+v", err, res)
	}
	code, body := do("GET", "/me", "")
	var me struct{ Name, Desktop string }
	if err := json.Unmarshal([]byte(body), &me); err != nil || code != 200 || me.Name != "maya" || me.Desktop != "/Home/Desktop" {
		t.Fatalf("/me: %d %+v %v", code, me, err)
	}
	if code, listing := do("PROPFIND", "/storage/dav"+me.Desktop+"/", "1"); code != 207 || !strings.Contains(listing, "<D:href>/storage/dav/Home/Desktop/x</D:href>") {
		t.Errorf("the desktop's listing (%d) has no x:\n%s", code, listing)
	}
}

// A symbolic link in a person's home leads nowhere through /storage/: not to a file of the host's, and not into
// another person's home. The home is a folder of a storage whose backend follows no link.
func TestTheHomeFollowsNoLinkOut(t *testing.T) {
	h, do := desktopHost(t)
	secret := filepath.Join(filepath.Dir(h.homes), "secret")
	if err := os.WriteFile(secret, []byte("HOSTSECRET"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Made on disk before any request, so what is served is read afresh: plain is, and the links are not.
	maya := filepath.Join(h.homes, "maya", "Desktop")
	for _, dir := range []string{maya, filepath.Join(h.homes, "sam")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(h.homes, "sam", "b"), []byte("SAMS"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(maya, "plain"), []byte("PLAIN"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, filepath.Join(maya, "secret")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(h.homes, "sam"), filepath.Join(maya, "sam")); err != nil {
		t.Fatal(err)
	}
	if code, body := do("GET", "/storage/dav/Home/Desktop/plain", ""); code != http.StatusOK || body != "PLAIN" {
		t.Errorf("GET plain as maya: %d %q", code, body)
	}
	for _, path := range []string{"/storage/dav/Home/Desktop/secret", "/storage/dav/Home/Desktop/sam/b"} {
		if code, body := do("GET", path, ""); code == http.StatusOK || strings.Contains(body, "HOSTSECRET") || strings.Contains(body, "SAMS") {
			t.Errorf("GET %s as maya: %d %q", path, code, body)
		}
	}
	// Nor in the computer, which makes no link there either.
	c := personComputer(t, h)
	if res := exec(t, c, "cat ~/Desktop/secret; cat ~/Desktop/sam/b; ln -s / ~/up; ln -s /etc ~/Desktop/etc; cat ~/up/etc/hostname ~/Desktop/etc/hostname"); strings.Contains(res.Stdout, "HOSTSECRET") || strings.Contains(res.Stdout, "SAMS") || res.Stdout != "" {
		t.Errorf("in the computer: %q %q", res.Stdout, res.Stderr)
	}
	for _, name := range []string{"up", "Desktop/etc"} {
		if _, err := os.Lstat(filepath.Join(h.homes, "maya", name)); err == nil {
			t.Errorf("the computer made the link %s", name)
		}
	}
}

// The name Home is the home's at /storage/: storages named Home and home are renamed there, in any case, and the
// person still sees all of them.
func TestAStorageNamedHomeIsRenamedAtStorage(t *testing.T) {
	_, do := desktopHost(t, "Home", "home")
	code, listing := do("PROPFIND", "/storage/dav/", "1")
	if code != 207 {
		t.Fatalf("PROPFIND /storage/dav/: %d %s", code, listing)
	}
	for _, name := range []string{"Home", "Home%20%282%29", "home%20%283%29"} {
		if !strings.Contains(listing, "<D:href>/storage/dav/"+name+"/</D:href>") {
			t.Errorf("no %s in /storage/dav/:\n%s", name, listing)
		}
	}
	// The storage that holds every person's home is none of theirs.
	if n := strings.Count(listing, "<D:href>"); n != 4 {
		t.Errorf("/storage/dav/ lists %d entries, not itself and three mounts:\n%s", n, listing)
	}
}

// A storage named Home is ~/files/Home in the computer, as before the home was a mount: the name is reserved only
// where the home is a mount.
func TestAStorageNamedHomeKeepsItsNameInTheComputer(t *testing.T) {
	h, _ := desktopHost(t, "Home")
	cfg, err := h.computer(context.Background(), "s", nil)
	if err != nil {
		t.Fatal(err)
	}
	var guests []string
	for _, m := range cfg.Mounts {
		guests = append(guests, m.Guest)
	}
	if !slices.Contains(guests, "/home/maya/files/Home") {
		t.Errorf("the computer's mounts: %q", guests)
	}
}

// /desktop/ is the page once it is built, and not found before: dist then holds only .gitkeep, which is not listed.
func TestTheDesktopPageIsNotFoundBeforeItIsBuilt(t *testing.T) {
	get := func(dist fstest.MapFS) (int, string) {
		w := httptest.NewRecorder()
		pageHandler(dist).ServeHTTP(w, httptest.NewRequest("GET", "/desktop/", nil))
		return w.Code, w.Body.String()
	}
	if code, body := get(fstest.MapFS{".gitkeep": {}}); code != http.StatusNotFound {
		t.Errorf("unbuilt: %d %q", code, body)
	}
	if code, body := get(fstest.MapFS{".gitkeep": {}, "index.html": {Data: []byte("the page")}}); code != http.StatusOK || body != "the page" {
		t.Errorf("built: %d %q", code, body)
	}
}

// The computer and /storage/ see one home: a file the computer writes in ~/Desktop is in the desktop's listing at
// once, though the folder was listed just before, and a file put over WebDAV is in the computer at once.
func TestTheComputerAndStorageShareTheHome(t *testing.T) {
	h, do := desktopHost(t)
	c := personComputer(t, h)
	if code, body := do("PROPFIND", "/storage/dav/Home/Desktop/", "1"); code != 207 || strings.Contains(body, "/x<") {
		t.Fatalf("PROPFIND before: %d %s", code, body)
	}
	if res := exec(t, c, "echo hi > ~/Desktop/x"); res.ExitCode != 0 {
		t.Fatalf("in the computer: %+v", res)
	}
	if code, body := do("PROPFIND", "/storage/dav/Home/Desktop/", "1"); code != 207 || !strings.Contains(body, "<D:href>/storage/dav/Home/Desktop/x</D:href>") {
		t.Errorf("the computer's file is not listed at once: %d %s", code, body)
	}
	if code, body := do("PUT", "/storage/dav/Home/Desktop/y", ""); code >= 300 {
		t.Fatalf("PUT: %d %s", code, body)
	}
	if res := exec(t, c, "ls ~/Desktop"); !strings.Contains(res.Stdout, "y") {
		t.Errorf("the file put over WebDAV is not in the computer at once: %q %q", res.Stdout, res.Stderr)
	}
}

// A session's computer after a restart has the home as it was: the homes storage is found again by its folder.
func TestTheHomeOutlivesARestart(t *testing.T) {
	data, homes := t.TempDir(), filepath.Join(t.TempDir(), "homes")
	start := func() *host {
		st, err := filestore.Open(filepath.Join(data, "settings.json"))
		if err != nil {
			t.Fatal(err)
		}
		lib, err := databox.New(databox.Options{Store: st, CacheDir: data, Prefix: "/storage"})
		if err != nil {
			t.Fatal(err)
		}
		h := newHost(lib, st, homes)
		if err := h.homesStorage(context.Background()); err != nil {
			t.Fatal(err)
		}
		return h
	}
	h := start()
	first := h.homesID
	c := personComputer(t, h)
	if res := exec(t, c, "echo kept > ~/Desktop/kept"); res.ExitCode != 0 {
		t.Fatalf("in the computer: %+v", res)
	}
	c.Close()
	if err := h.files.Close(); err != nil { // sends what the computer saved
		t.Fatal(err)
	}
	h = start()
	defer h.files.Close()
	if h.homesID != first {
		t.Errorf("the homes storage after a restart: %s, not %s", h.homesID, first)
	}
	if res := exec(t, personComputer(t, h), "cat ~/Desktop/kept"); res.Stdout != "kept\n" {
		t.Errorf("after a restart: %q %q", res.Stdout, res.Stderr)
	}
}

// personComputer is Maya's computer for the session "s", closed with the test.
func personComputer(t *testing.T, h *host) *computer.Computer {
	t.Helper()
	cfg, err := h.computer(context.Background(), "s", nil)
	if err != nil {
		t.Fatal(err)
	}
	c, err := computer.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func exec(t *testing.T, c *computer.Computer, script string) *gbash.ExecutionResult {
	t.Helper()
	res, err := c.Exec(context.Background(), &gbash.ExecutionRequest{Script: script})
	if err != nil {
		t.Fatal(err)
	}
	return res
}

// The homes storage is the homes folder itself, however its path is written: a host started again with the folder
// reached by another path (a link to it, /tmp and /private/tmp) finds the same storage, and no one sees a local
// storage over the homes folder, not even one an earlier start made under another spelling.
func TestTheHomesStorageIsFoundByItsFolder(t *testing.T) {
	data, real := t.TempDir(), t.TempDir()
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	start := func(homes string) *host {
		st, err := filestore.Open(filepath.Join(data, "settings.json"))
		if err != nil {
			t.Fatal(err)
		}
		lib, err := databox.New(databox.Options{Store: st, CacheDir: data, Prefix: "/storage"})
		if err != nil {
			t.Fatal(err)
		}
		h := newHost(lib, st, homes)
		if err := h.homesStorage(context.Background()); err != nil {
			t.Fatal(err)
		}
		return h
	}
	h := start(filepath.Join(link, "homes"))
	first := h.homesID
	if err := os.MkdirAll(filepath.Join(real, "homes", "sam"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(real, "homes", "sam", "b"), []byte("SAMS"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A second local storage over the same folder, as a start before this fix could leave behind.
	if _, err := h.files.Create(context.Background(), store.Record{Name: "Homes", Type: "local", Root: filepath.Join(real, "homes")}, nil); err != nil {
		t.Fatal(err)
	}
	if err := h.files.Close(); err != nil {
		t.Fatal(err)
	}

	h = start(filepath.Join(real, "homes"))
	defer h.files.Close()
	if h.homesID != first {
		t.Errorf("the homes storage after a restart: %s, not %s", h.homesID, first)
	}
	if rs, _ := h.records.Records(); len(rs) != 2 {
		t.Errorf("records after a restart: %+v", rs)
	}
	do := serve(t, h)
	if code, listing := do("PROPFIND", "/storage/dav/", "1"); code != 207 || strings.Count(listing, "<D:href>") != 2 || !strings.Contains(listing, "<D:href>/storage/dav/Home/</D:href>") {
		t.Errorf("Maya's /storage/dav/ (%d) is not herself and Home alone:\n%s", code, listing)
	}
	for _, name := range []string{"Homes", "Homes%20%282%29"} {
		if code, body := do("GET", "/storage/dav/"+name+"/sam/b", ""); code == http.StatusOK || strings.Contains(body, "SAMS") {
			t.Errorf("GET %s/sam/b as maya: %d %q", name, code, body)
		}
	}
}

// A storage that may be the homes cannot be told from another while its folder cannot be looked at
// (moved, or a stat failing under load), so it is hidden then rather than shown to every person.
func TestTheHomesStorageStaysHiddenWhenItsFolderCannotBeLookedAt(t *testing.T) {
	data, homes := t.TempDir(), filepath.Join(t.TempDir(), "homes")
	st, err := filestore.Open(filepath.Join(data, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	lib, err := databox.New(databox.Options{Store: st, CacheDir: data, Prefix: "/storage"})
	if err != nil {
		t.Fatal(err)
	}
	defer lib.Close()
	h := newHost(lib, st, homes)
	if err := h.homesStorage(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(homes, homes+"-moved"); err != nil {
		t.Fatal(err)
	}
	maya, _ := find("maya")
	ns, _ := h.storagesOf(maya)
	for _, m := range ns.Mounts {
		if m.Storage == h.homesID {
			t.Errorf("Maya's storages list the homes storage, as %q, while its folder cannot be looked at", m.Name)
		}
	}
}

// A session folder moved between two starts keeps the person's home: the homes storage is found again only by a
// record whose folder is the homes folder, and the earlier start's record, whose folder is gone, is not adopted.
func TestTheHomeOutlivesAMovedSessionFolder(t *testing.T) {
	before := filepath.Join(t.TempDir(), "sessions")
	start := func(dir string) *host {
		storage := filepath.Join(dir, "storage")
		st, err := filestore.Open(filepath.Join(storage, "settings.json"))
		if err != nil {
			t.Fatal(err)
		}
		lib, err := databox.New(databox.Options{Store: st, CacheDir: storage, Prefix: "/storage"})
		if err != nil {
			t.Fatal(err)
		}
		h := newHost(lib, st, filepath.Join(dir, "homes"))
		if err := h.homesStorage(context.Background()); err != nil {
			t.Fatal(err)
		}
		return h
	}
	h := start(before)
	c := personComputer(t, h)
	if res := exec(t, c, "echo kept > ~/Desktop/kept"); res.ExitCode != 0 {
		t.Fatalf("in the computer: %+v", res)
	}
	c.Close()
	if err := h.files.Close(); err != nil {
		t.Fatal(err)
	}
	after := filepath.Join(t.TempDir(), "sessions")
	if err := os.Rename(before, after); err != nil {
		t.Fatal(err)
	}
	h = start(after)
	defer h.files.Close()
	if res := exec(t, personComputer(t, h), "cat ~/Desktop/kept"); res.Stdout != "kept\n" {
		t.Errorf("after the session folder moved: %q %q", res.Stdout, res.Stderr)
	}
	if _, err := os.Stat(before); err == nil {
		t.Errorf("the old session folder was made again")
	}
}
