// host is harness-ui's reference host for a server several people share: one Pi Durable engine and
// one harness-ui agent serve everyone, and this file is the policy. Its people are databox's sample
// people (Maya, Daniel and Sam), chosen from a page with no password, as databox's demo chooses them;
// each has their own threads, home and storages. The libraries know nothing of people: the host tells
// them through server.Threads, agent.Options.CwdFor and databox's Namespace, keyed by the session
// each call names.
//
//	host -model <provider/id>[,...] [-session-dir sessions] [-system-file instructions.md] [-curl prefixes]
//	     [-elevenlabs-key-env ELEVENLABS_API_KEY] [-elevenlabs-agent <id>]
//
// The model's key is everyone's, read from the variable pi-ai reads its provider's key from
// (GEMINI_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY): pi-durable-go's Config.KeyEnv.
//
// Each session gets its own computer (pi-durable-go's per-session Environment), made at its first
// tool call and closed with the session, like a process of the person's: their home at /home/<id>
// (on disk at -session-dir/homes/<id>, the same in all their computers), its own /tmp, the
// computer's extra commands (PDFs), curl to the URL prefixes -curl names (gbash's allowlist: GET and
// HEAD, never a private or loopback address), and python3 (the computer module's own CPython for
// WASI). Each storage they may see is a folder of ~/files there.
//
// The storages are databox's sample ones (package sample), on fake servers started in this process
// at each start, added through the host's library with the sample's owners: Company documents and
// the Archive everyone's, Maya's files Maya's, Client work Sam's.
//
// Two pages: harness-ui's chat at /, and at /desktop/ the desktop (page/), with each storage as an
// app, the person's ~/Desktop as its icons and the chat in its right sidebar. The page reads the
// home through databox's routes, where it is the mount Home, and asks /me for the person and their
// desktop folder.
//
// Who owns which thread and storage is kept in memory: a restart forgets both, and removes every storage but the
// homes before it adds the sample's again. A real host keeps them in its own database. With no sign-in, the host
// listens on this machine alone (loopback), as databox's demo does.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"html/template"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/Lakeshore-Labs/computer"
	"github.com/Lakeshore-Labs/computer/extra"
	"github.com/Lakeshore-Labs/computer/wasm"
	"github.com/Lakeshore-Labs/databox"
	"github.com/Lakeshore-Labs/databox/filestore"
	"github.com/Lakeshore-Labs/databox/sample"
	"github.com/Lakeshore-Labs/databox/store"
	"github.com/Lakeshore-Labs/gbash"
	acp "github.com/coder/acp-go-sdk"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/spf13/afero"

	durable "github.com/Lakeshore-Labs/pi-durable-go"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	"github.com/Lakeshore-Labs/harness-ui/apps/web"
	"github.com/Lakeshore-Labs/harness-ui/sandbox"
	"github.com/Lakeshore-Labs/harness-ui/server"
)

// host is the policy: whose each thread and storage is.
type host struct {
	mu       sync.Mutex
	owners   map[string]string // thread (ACP session id) → person id
	storages map[string]string // storage id → person id, "" for everyone's; a storage not here is no one's
	fakes    map[string]bool   // host:port of each sample server, the only addresses a storage may connect to
	curl     []string          // the URL prefixes curl may reach in the computers
	homes    string            // each person's home, on disk at homes/<id>
	homesID  string            // the storage of the homes folder, whose folder <id> is their Home at /storage/
	files    *databox.Storages // the storages
	records  *filestore.File   // their records
	py       *computer.Python  // python3 in every computer, nil for none

	termMu    sync.Mutex
	terminals map[string]*computer.Computer // person id → the computer of their terminal, closed when the host stops
}

// find is the sample person of an id.
func find(id string) (sample.Person, bool) {
	for _, p := range sample.People {
		if p.ID == id {
			return p, true
		}
	}
	return sample.Person{}, false
}

type personKey struct{}

// current is the request's person, put in its context by chosen.
func current(ctx context.Context) (sample.Person, bool) {
	p, ok := ctx.Value(personKey{}).(sample.Person)
	return p, ok
}

// connect is where a storage may connect: to the sample servers, at their exact addresses, and
// nowhere else, as databox's demo allows its fakes.
func (h *host) connect(_ context.Context, to databox.Target) error {
	if h.fakes[to.Host+":"+to.Port] {
		return nil
	}
	return fmt.Errorf("this example connects only to its own sample servers, not %s", net.JoinHostPort(to.Host, to.Port))
}

// renewSamples adds the storages of the sample servers, which are started before the library is opened: it is told
// their addresses then (databox.Options.Allow). It first removes every storage but the homes: the sample servers are
// new at each start, and a storage may connect only to them (connect), so no storage an earlier start or a person
// added reaches anything now.
func (h *host) renewSamples(ctx context.Context, s *sample.Servers) error {
	rs, err := h.records.Records()
	if err != nil {
		return err
	}
	for _, r := range rs {
		if r.ID == h.homesID {
			continue
		}
		if _, err := h.files.Delete(r.ID, true); err != nil { // what it had not sent goes to a server that is gone
			return fmt.Errorf("removing %s: %w", r.Name, err)
		}
	}
	return h.addSamples(ctx, s)
}

// listenAddr refuses an address other than this machine's own, as databox's demo does: with no sign-in, anyone who
// reached the host could be any of its people.
func listenAddr(addr string) error {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	if ip := net.ParseIP(host); host != "localhost" && (ip == nil || !ip.IsLoopback()) {
		return fmt.Errorf("the host listens on this machine only, not %q: with no sign-in, anyone who reached it could be any of its people", addr)
	}
	return nil
}

// addSamples adds the sample storages through the library, each owned as the sample says, as
// databox's demo adds them.
func (h *host) addSamples(ctx context.Context, s *sample.Servers) error {
	for _, a := range s.Addrs() {
		h.fakes[a] = true
	}
	for _, st := range s.Storages() {
		res, err := h.files.Add(ctx, databox.Namespace{MayAdd: true}, st.Request)
		if err != nil {
			return fmt.Errorf("adding %s: %w", st.Request.Name, err)
		}
		if res.ID == "" {
			return fmt.Errorf("adding %s: rclone asked %s", st.Request.Name, res.Question.Name)
		}
		h.own(res.ID, st.Owner)
	}
	return nil
}

// own records whose a storage is: a person's id, or "" for everyone's.
func (h *host) own(storage, person string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.storages[storage] = person
}

func (h *host) storageOwner(storage string) (string, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	owner, ok := h.storages[storage]
	return owner, ok
}

// storagesOf is what a person sees of the host's storages: their own and everyone's, but those over the homes
// folder, under their names, as databox's demo's namespace gives them. A storage they add is theirs.
func (h *host) storagesOf(p sample.Person) (databox.Namespace, error) {
	rs, err := h.records.Records()
	ns := databox.Namespace{Subject: p.ID, MayAdd: true, Added: func(id string) error {
		h.own(id, p.ID)
		return nil
	}}
	seen := map[string]bool{}
	for _, r := range rs {
		if owner, ok := h.storageOwner(r.ID); !ok || (owner != "" && owner != p.ID) || h.overHomes(r) {
			continue
		}
		name := r.Name
		for n := 2; seen[name]; n++ {
			name = fmt.Sprintf("%s (%d)", r.Name, n)
		}
		seen[name] = true
		ns.Mounts = append(ns.Mounts, databox.Mount{Name: name, Storage: r.ID, ReadOnly: r.ReadOnly})
		ns.MayManage = append(ns.MayManage, r.ID)
	}
	return ns, err
}

// namespace is what a person sees at /storage/: their home, as the mount Home, and their storages. The
// computer has the home as its own mount and the storages under ~/files, so it uses storagesOf alone.
// The home is the person's folder of the homes storage, as databox's demo mounts its homes: a local
// storage, whose backend follows no symbolic link (databox's docs/model.md, "confined"). The name Home
// is the home's here, in any case, as the demo's is: a storage named Home or home is renamed.
func (h *host) namespace(p sample.Person) (databox.Namespace, error) {
	if _, err := h.home(context.Background(), p); err != nil {
		return databox.Namespace{}, err
	}
	ns, err := h.storagesOf(p)
	mounts := []databox.Mount{h.homeMount(p)}
	seen := map[string]bool{"home": true}
	for _, mount := range ns.Mounts {
		name := mount.Name
		for n := 2; seen[strings.ToLower(mount.Name)]; n++ {
			mount.Name = fmt.Sprintf("%s (%d)", name, n)
		}
		seen[strings.ToLower(mount.Name)] = true
		mounts = append(mounts, mount)
	}
	ns.Mounts = mounts
	return ns, err
}

// homesStorage makes the homes folder a local storage of databox's, or finds the one made at an earlier
// start, so that each person's home is a folder of it at /storage/. It finds it only by a local record
// whose folder is the homes folder itself, not by how the path is written (/tmp/x and /private/tmp/x, a
// link to it): a record whose folder cannot be looked at, as one is after the session folder moved, is not it.
func (h *host) homesStorage(ctx context.Context) error {
	root, err := filepath.Abs(h.homes)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return err
	}
	homes, err := os.Stat(root)
	if err != nil {
		return err
	}
	rs, err := h.records.Records()
	if err != nil {
		return err
	}
	for _, r := range rs {
		if r.Type != "local" {
			continue
		}
		if fi, err := os.Stat(r.Root); err == nil && os.SameFile(fi, homes) {
			h.homesID = r.ID
			return nil
		}
	}
	r, err := h.files.Create(ctx, store.Record{Name: "Homes", Type: "local", Root: root}, nil)
	h.homesID = r.ID
	return err
}

// overHomes is whether a storage must be hidden as the homes, which hold every person's home: the homes
// storage, or a local one over the homes folder, compared as homesStorage compares them. A local storage
// whose folder or the homes' cannot be looked at counts as over the homes: it is hidden rather than shown.
func (h *host) overHomes(r store.Record) bool {
	if r.Type != "local" {
		return false
	}
	if r.ID == h.homesID {
		return true
	}
	root, err := os.Stat(r.Root)
	if err != nil {
		return true
	}
	homes, err := os.Stat(h.homes)
	return err != nil || os.SameFile(root, homes)
}

// writeHomes writes each sample person's home files (sample.WriteHome) into their folder of the homes, once:
// a home that is there already is theirs as it is.
func (h *host) writeHomes() error {
	for _, p := range sample.People {
		dir := filepath.Join(h.homes, p.ID)
		if _, err := os.Stat(dir); !errors.Is(err, fs.ErrNotExist) {
			if err != nil {
				return err
			}
			continue
		}
		if err := sample.WriteHome(dir, p); err != nil {
			return err
		}
	}
	return nil
}

// desktop is the folder of a person's namespace whose entries are the desktop's icons: their ~/Desktop.
const desktop = "/Home/Desktop"

// pageTools names the page's tools server: agent.Options.AppTools and the key of durable.Config.MCPServers.
const pageTools = "web"

// drawing is the page's generative UI tools (packages/ui generative-ui.tsx), which only draw in the chat.
var drawing = []string{"render_spec", "show_widget", "read_me", "edit_widget"}

// pageToolsExposure offers them, which the page's instructions tell the agent to call by name, to the model directly
// (pi's toolExposure "direct"), and runs them without asking in every mode (Codex's approval mode "approve"). The
// server's other tools (the page's browser tools) stay behind tool_search, since offered all at once they drew the
// model away, and ask as the session's mode says.
var pageToolsExposure = func() map[string]durable.MCPServer {
	s := durable.MCPServer{ToolExposure: map[string]string{}, Tools: map[string]durable.MCPTool{}}
	for _, name := range drawing {
		s.ToolExposure[name] = "direct"
		s.Tools[name] = durable.MCPTool{ApprovalMode: "approve"}
	}
	return map[string]durable.MCPServer{pageTools: s}
}()

// homeMount is a person's home in their namespace: their folder of the homes storage.
func (h *host) homeMount(p sample.Person) databox.Mount {
	return databox.Mount{Name: "Home", Storage: h.homesID, Path: p.ID}
}

// home is a person's home, made with its Desktop folder: the mount Home at /storage/ and the home of
// every computer of theirs, one filesystem through databox, so each sees what the other wrote at once,
// as databox's demo mounts its homes.
func (h *host) home(ctx context.Context, p sample.Person) (afero.Fs, error) {
	fsys, err := h.files.Fs(ctx, h.homeMount(p))
	if err != nil {
		return nil, err
	}
	return fsys, fsys.MkdirAll("/Desktop", 0o700)
}

// routes are the host's routes but voice's, each behind chosen: the chooser at /choose, the agent's (api, server.Handler)
// at /agent/, databox's at /storage/, the person's terminal at /computer/terminal, /me, the desktop page at /desktop/
// and the chat at /.
func (h *host) routes(mux *http.ServeMux, api http.Handler) {
	mux.HandleFunc("/choose", h.choose)
	mux.Handle("/agent/", http.StripPrefix("/agent", h.guard(api)))
	// The person is a cookie, so a request another origin's page sends is refused, as databox asks
	// of such a host: a page on a sibling subdomain (the sandbox's) would otherwise add a storage.
	mux.Handle("/storage/", http.NewCrossOriginProtection().Handler(h.files.Handler(func(r *http.Request) (databox.Namespace, error) {
		p, ok := current(r.Context())
		if !ok {
			return databox.Namespace{}, databox.StatusError{Status: http.StatusUnauthorized, Msg: "Choose who you are first."}
		}
		return h.namespace(p)
	})))
	mux.Handle("/computer/terminal", sameOrigin(computer.TerminalHandler(func(r *http.Request) (*computer.Computer, string, error) {
		p, ok := current(r.Context())
		if !ok { // chosen answers 401 first
			return nil, "", fs.ErrPermission
		}
		c, err := h.terminal(context.WithoutCancel(r.Context()), p)
		return c, homeOf(p), err
	})))
	mux.HandleFunc("GET /me", h.me)
	mux.Handle("/desktop/", pageHandler(page()))
	mux.Handle("/", web.Handler())
}

// me answers who the person is and their desktop's folder, for the desktop page.
func (h *host) me(w http.ResponseWriter, r *http.Request) {
	p, _ := current(r.Context())
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"name": p.ID, "desktop": desktop})
}

var chooser = template.Must(template.New("").Parse(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Choose who you are</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#fafafa;color:#171717;
font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:min(440px,92vw)}h1{font-size:22px;font-weight:600;margin:0 0 6px}p{margin:0 0 22px;color:#737373}
form{display:grid;gap:10px}button{display:flex;align-items:center;gap:12px;width:100%;padding:12px 14px;border:1px solid #e5e5e5;
border-radius:12px;background:#fff;font:inherit;text-align:left;cursor:pointer}button:hover{border-color:#a3a3a3}
.a{width:36px;height:36px;border-radius:50%;background:#171717;color:#fff;display:grid;place-items:center;font-size:13px;font-weight:600}
.n{font-weight:600}.r{font-size:13px;color:#737373}
</style></head><body><main>
<h1>Choose who you are</h1><p>This example has three people and no passwords. Each has their own threads, home and storages.</p>
<form method="post" action="/choose"><input type="hidden" name="then" value="{{.Then}}">
{{range .People}}<button name="person" value="{{.ID}}"><span class="a">{{.Initials}}</span><span><span class="n">{{.Name}}</span><br><span class="r">{{.Role}}</span></span></button>
{{end}}</form>
</main></body></html>`))

// choose shows the people, and makes the one chosen the browser's person: a cookie naming them, no
// password, as databox's demo chooses. It goes back to the page it was shown in place of (then).
func (h *host) choose(w http.ResponseWriter, r *http.Request) {
	then := r.URL.RequestURI()
	if r.URL.Path == "/choose" {
		then = r.FormValue("then")
	}
	if !strings.HasPrefix(then, "/") || strings.HasPrefix(then, "//") || strings.HasPrefix(then, "/\\") {
		then = "/" // a path of this host's only
	}
	if r.Method == http.MethodPost && r.URL.Path == "/choose" {
		if p, ok := find(r.PostFormValue("person")); ok {
			http.SetCookie(w, &http.Cookie{Name: "person", Value: p.ID, Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode})
			http.Redirect(w, r, then, http.StatusSeeOther)
			return
		}
	}
	type card struct {
		sample.Person
		Initials string
	}
	var cards []card
	for _, p := range sample.People {
		var in strings.Builder
		for w := range strings.FieldsSeq(p.Name) {
			in.WriteString(w[:1])
		}
		cards = append(cards, card{p, in.String()})
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = chooser.Execute(w, map[string]any{"Then": then, "People": cards})
}

// chosen puts the person the cookie names in the request's context, as databox's demo's signedIn does. A
// request without one is no one: the agent's, databox's, /me and voice answer 401, and a page is the chooser.
func (h *host) chosen(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c, err := r.Cookie("person"); err == nil {
			if p, ok := find(c.Value); ok {
				next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), personKey{}, p)))
				return
			}
		}
		switch path := r.URL.Path; {
		case path == "/choose":
			next.ServeHTTP(w, r)
		case path == "/me" || strings.HasPrefix(path, "/agent/") || strings.HasPrefix(path, "/storage/") || strings.HasPrefix(path, "/voice/") || strings.HasPrefix(path, "/computer/"):
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			io.WriteString(w, `{"error":"Choose who you are first, at /choose."}`)
		default:
			h.choose(w, r)
		}
	})
}

// guard lets the person reach only their own threads. The host doesn't mount server.AGUI, whose runs
// name their thread in the body.
func (h *host) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, ok := current(r.Context())
		if !ok {
			http.Error(w, "choose who you are at /choose", http.StatusUnauthorized)
			return
		}
		rest, _ := strings.CutPrefix(r.URL.Path, "/threads/")
		if id, _, _ := strings.Cut(rest, "/"); rest != r.URL.Path && h.owner(id) != p.ID {
			http.NotFound(w, r)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (h *host) owner(thread string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.owners[thread]
}

// threads is harness-ui's record of whose threads are whose; list is every thread (agent.Agent's Threads).
func (h *host) threads(list func(context.Context) ([]agent.Summary, error)) server.Threads {
	return server.Threads{
		List: func(ctx context.Context) ([]agent.Summary, error) {
			p, _ := current(ctx)
			all, err := list(ctx)
			mine := []agent.Summary{}
			for _, t := range all {
				if h.owner(t.ID) == p.ID {
					mine = append(mine, t)
				}
			}
			return mine, err
		},
		Created: func(ctx context.Context, id string) error {
			p, ok := current(ctx)
			if !ok {
				return errors.New("a thread of no one's")
			}
			h.mu.Lock()
			defer h.mu.Unlock()
			h.owners[id] = p.ID
			return nil
		},
		Deleted: func(_ context.Context, id string) error {
			h.mu.Lock()
			delete(h.owners, id)
			h.mu.Unlock()
			return nil
		},
	}
}

// computer is a session's computer, like a process of its person's: their home (homes/<id>, at /home/<id> in
// every computer of theirs, so it outlives the session's computer and restarts), its own /tmp, and their storages.
func (h *host) computer(ctx context.Context, session string, py *computer.Python) (computer.Config, error) {
	p, ok := find(h.owner(session))
	if !ok {
		return computer.Config{}, errors.New("a computer for no one's session")
	}
	return h.computerOf(ctx, p, py)
}

// computerOf is a computer of the person's: a session's, or their terminal's.
func (h *host) computerOf(ctx context.Context, p sample.Person, py *computer.Python) (computer.Config, error) {
	home, err := h.home(ctx, p) // the person's, in every computer of theirs
	if err != nil {
		return computer.Config{}, err
	}
	cfg := computer.Config{
		Mounts: []computer.Mount{{Guest: homeOf(p), FS: home}}, WorkDir: homeOf(p), User: p.ID, Python: py,
		Commands: extra.Commands(),
	}
	// Each storage a folder of ~/files, the same files the person sees at /storage/.
	ns, err := h.storagesOf(p)
	if err != nil {
		return cfg, err
	}
	for _, mount := range ns.Mounts {
		fsys, err := h.files.Fs(ctx, mount)
		if err != nil {
			log.Printf("%s is not mounted: %v", mount.Name, err)
			continue
		}
		// A mount's folder must be there in the mount around it. A file of that name in the home
		// is the person's: the storage is left out, not the computer.
		if err := home.MkdirAll("/files/"+mount.Name, 0o700); err != nil {
			log.Printf("%s is not mounted: %v", mount.Name, err)
			continue
		}
		cfg.Mounts = append(cfg.Mounts, computer.Mount{Guest: homeOf(p) + "/files/" + mount.Name, FS: fsys, ReadOnly: mount.ReadOnly})
	}
	if len(h.curl) > 0 { // never this host, its network or a cloud's metadata address
		cfg.Options = []gbash.Option{gbash.WithNetwork(&gbash.NetworkConfig{AllowedURLPrefixes: h.curl, DenyPrivateRanges: true})}
	}
	return cfg, nil
}

// homeOf is a person's home, the working directory of their sessions and computers.
func homeOf(p sample.Person) string { return "/home/" + p.ID }

// environment makes a session's computer, as pi-durable-go's Environment for that session (Config.Environment),
// which the engine closes with the session: on session/close or delete, or when the engine stops.
func (h *host) environment(py *computer.Python) func(ctx context.Context, session string) (durable.Environment, error) {
	return func(ctx context.Context, session string) (durable.Environment, error) {
		cfg, err := h.computer(ctx, session, py)
		if err != nil {
			return nil, err
		}
		c, err := computer.New(cfg)
		if err != nil {
			return nil, err
		}
		return sessionComputer{c.Environment(), c}, nil
	}
}

// terminal is the computer of the person's terminal, one for each person, made as a session's is when they first
// open it, and kept until the host stops: what runs in it, and its working directory, are theirs in every terminal.
func (h *host) terminal(ctx context.Context, p sample.Person) (*computer.Computer, error) {
	h.termMu.Lock()
	defer h.termMu.Unlock()
	if c, ok := h.terminals[p.ID]; ok {
		return c, nil
	}
	cfg, err := h.computerOf(ctx, p, h.py)
	if err != nil {
		return nil, err
	}
	c, err := computer.New(cfg)
	if err != nil {
		return nil, err
	}
	if h.terminals == nil {
		h.terminals = map[string]*computer.Computer{}
	}
	h.terminals[p.ID] = c
	return c, nil
}

// closeTerminals closes the terminals' computers, when the host stops.
func (h *host) closeTerminals() {
	h.termMu.Lock()
	defer h.termMu.Unlock()
	for id, c := range h.terminals {
		if err := c.Close(); err != nil {
			log.Printf("%s's terminal: %v", id, err)
		}
		delete(h.terminals, id)
	}
}

// sameOrigin refuses a request another origin's page sends, as /storage/'s check does, whatever its method: a
// WebSocket opens with a GET, which http.CrossOriginProtection lets through as a safe method.
func sameOrigin(next http.Handler) http.Handler {
	check := http.NewCrossOriginProtection()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asUnsafe := r.Clone(r.Context())
		asUnsafe.Method = http.MethodPost
		if err := check.Check(asUnsafe); err != nil {
			http.Error(w, err.Error(), http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// sessionComputer is a session's computer as its Environment: closing it closes the computer.
type sessionComputer struct {
	*computer.Environment
	c *computer.Computer
}

func (s sessionComputer) Close() error { return s.c.Close() }

// elevenLabs passes a request on to ElevenLabs with the key, and ElevenLabs' answer back as it is (no new shape):
// the voice agent's conversation token (GET, Happy's packages/happy-server/sources/app/api/routes/voiceRoutes.ts@b5acacf:177-181,
// MIT, without its quota and user id), a Scribe single-use token (POST, assistant-ui's
// examples/with-elevenlabs-scribe/app/api/scribe-token/route.ts@5cefd82) and speech (POST, the page's body, streamed
// back). Of the page's query only the parameters named in pass go on (speech: its output_format), so a person can't
// change what the host set (the agent, enable_logging).
func elevenLabs(method, endpoint, key string, pass ...string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		target, err := url.Parse("https://api.elevenlabs.io" + endpoint)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		q := target.Query()
		for _, name := range pass {
			if v := r.URL.Query().Get(name); v != "" {
				q.Set(name, v)
			}
		}
		target.RawQuery = q.Encode()
		u := target.String()
		req, err := http.NewRequestWithContext(r.Context(), method, u, r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		req.Header.Set("xi-api-key", key)
		req.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		defer res.Body.Close()
		w.Header().Set("Content-Type", res.Header.Get("Content-Type"))
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(res.StatusCode)
		// Each chunk on as it comes, so the page plays speech while it is made.
		rc := http.NewResponseController(w)
		buf := make([]byte, 4096)
		for {
			n, err := res.Body.Read(buf)
			if n > 0 {
				w.Write(buf[:n])
				rc.Flush()
			}
			if err != nil {
				return
			}
		}
	}
}

func main() {
	addr := flag.String("addr", "127.0.0.1:8100", "listen address, on this machine only (loopback): the host has no sign-in")
	models := flag.String("model", "", "the models, by pi-ai's catalog names, provider/id, comma-separated: the first is the default, and its :thinking suffix (provider/id:high) a new session's level; each provider's key is read from the variable pi-ai reads it from (GEMINI_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY)")
	systemFile := flag.String("system-file", "", "instructions added to the agent's own")
	sessionDir := flag.String("session-dir", "sessions", "where the engine keeps the conversations, and the host the homes, the storages' records and the sample Archive")
	curl := flag.String("curl", "", "the URL prefixes curl may reach in the computers, comma-separated (https://api.github.com/,https://en.wikipedia.org/); no curl when empty")
	voiceAgent := flag.String("elevenlabs-agent", "", "the ElevenLabs agent people call by voice with ?voice=agent (packages/voice-elevenlabs/agents.json); the one-AI call needs none")
	voiceKeyEnv := flag.String("elevenlabs-key-env", "ELEVENLABS_API_KEY", "the environment variable holding the ElevenLabs API key; no voice when it is unset")
	voiceID := flag.String("elevenlabs-voice", "XrExE9yKIg1WjnnlVkGX", "the ElevenLabs voice answers are spoken in, when the page talks to the chat itself (Matilda, appbox's: platform/chat.go)")
	flag.Parse()
	if err := listenAddr(*addr); err != nil {
		log.Fatal(err)
	}

	h := &host{owners: map[string]string{}, storages: map[string]string{}, fakes: map[string]bool{}}
	if *curl != "" {
		h.curl = strings.Split(*curl, ",")
	}
	var ms []durable.Model // pi-ai's catalog names; the key from the environment (KeyEnv), the first's :thinking a new session's level
	for _, name := range strings.Split(*models, ",") {
		ms = append(ms, durable.Model{Name: strings.TrimSpace(name)})
	}
	if err := os.MkdirAll(*sessionDir, 0o700); err != nil {
		log.Fatal(err)
	}
	// python3: the CPython for WASI the computer module carries, compiled once and shared by every computer.
	cache, err := os.UserCacheDir()
	if err != nil {
		log.Fatal(err)
	}
	py, err := computer.EmbeddedPython(context.Background(), wasm.Program{MaxRuns: 8, CacheDir: filepath.Join(cache, "harness-ui-host", "wasm")})
	if err != nil {
		log.Fatal(err)
	}
	h.py = py
	h.homes = filepath.Join(*sessionDir, "homes") // each person's home
	// The storages, kept by databox in -session-dir/storage: each is a folder of ~/files in every
	// computer, and databox's routes are at /storage/.
	storage := filepath.Join(*sessionDir, "storage")
	if h.records, err = filestore.Open(filepath.Join(storage, "settings.json")); err != nil {
		log.Fatal(err)
	}
	samples, err := sample.Start(filepath.Join(*sessionDir, "sample-archive"))
	if err != nil {
		log.Fatal(err)
	}
	if h.files, err = databox.New(databox.Options{Store: h.records, CacheDir: storage, Prefix: "/storage", Connect: h.connect, Allow: samples.Addrs()}); err != nil {
		log.Fatal(err)
	}
	if err := h.homesStorage(context.Background()); err != nil {
		log.Fatal(err)
	}
	if err := h.writeHomes(); err != nil {
		log.Fatal(err)
	}
	if err := h.renewSamples(context.Background(), samples); err != nil {
		log.Fatal(err)
	}
	opts := agent.Options{CwdFor: func(ctx context.Context) string {
		p, _ := current(ctx)
		return homeOf(p)
	}, AppTools: &mcp.Implementation{Name: pageTools}}
	if *systemFile != "" {
		text, err := os.ReadFile(*systemFile)
		if err != nil {
			log.Fatal(err)
		}
		opts.SystemPrompt = &acp.SystemPrompt{Mode: acp.SystemPromptModeAppend, Content: []acp.ContentBlock{acp.TextBlock(string(text))}}
	}
	mux := http.NewServeMux()
	var api http.Handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "Start the host with -model to enable Pi Durable.", http.StatusServiceUnavailable)
	})
	embedded := strings.TrimSpace(*models) != ""
	requests, endRequests := context.WithCancel(context.Background())
	defer endRequests()
	dir, err := os.Getwd()
	if err != nil {
		log.Fatal(err)
	}
	stopHarnesses := localHarnesses(requests, mux, dir, opts, embedded)
	if embedded {
		engine, err := durable.Start(context.Background(), durable.Config{Models: ms, KeyEnv: os.Getenv, Storage: *sessionDir, Environment: h.environment(py), MCPServers: pageToolsExposure})
		if err != nil {
			log.Fatal(err)
		}
		a, err := agent.New(context.Background(), engine, opts)
		if err != nil {
			engine.Close()
			log.Fatal(err)
		}
		// An engine that ends by itself is a fault to look into, not to start again blindly (pi-durable-go's
		// Start): the host ends with its reason, and whatever runs the host decides what next.
		go func() {
			<-engine.Done()
			stopHarnesses()
			log.Fatalf("the engine ended: %v", engine.Err())
		}()
		api = server.Handler(func(*http.Request) (*agent.Agent, error) { return a, nil }, h.threads(a.Threads))
	}
	h.routes(mux, api)

	// The bundled chat also runs against a single agent in the CLI. Only this host advertises a picker.
	chatPage := web.Handler()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Has("picker") || q.Has("url") {
			chatPage.ServeHTTP(w, r)
			return
		}
		q.Set("picker", "1")
		if q.Has("thread") && !q.Has("harness") {
			q.Set("harness", "durable")
		}
		http.Redirect(w, r, "/?"+q.Encode(), http.StatusFound)
	})
	// Voice with the key: the one-AI call's transcription and speech; the hosted agent's token with -elevenlabs-agent.
	if key := os.Getenv(*voiceKeyEnv); key != "" {
		if *voiceAgent != "" {
			mux.Handle("GET /voice/token", elevenLabs(http.MethodGet, "/v1/convai/conversation/token?agent_id="+url.QueryEscape(*voiceAgent), key))
		}
		mux.Handle("POST /voice/scribe-token", elevenLabs(http.MethodPost, "/v1/single-use-token/realtime_scribe", key))
		mux.Handle("POST /voice/speech", elevenLabs(http.MethodPost, "/v1/text-to-speech/"+url.PathEscape(*voiceID)+"/stream?enable_logging=false", key, "output_format")) // appbox's: ElevenLabs keeps nothing
	}
	routes := h.chosen(mux)
	// MCP app views load in basic-host's sandbox proxy page at sandbox.<this host>: an origin of its
	// own, all MCP Apps asks of it, on this one server; the UI derives its address.
	views := sandbox.Handler()
	// requests is every request's context: ending it ends the streams a page keeps open (a thread's
	// state), which Shutdown would otherwise wait for.
	srv := &http.Server{Addr: *addr, BaseContext: func(net.Listener) context.Context { return requests }, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.Host, "sandbox.") {
			views.ServeHTTP(w, r)
			return
		}
		routes.ServeHTTP(w, r)
	})}
	// On a signal the host stops taking requests and closes the terminals' computers, and then databox
	// sends what the computers saved before the process ends, and the sample servers stop. A tool call
	// still running then may find its storage closed.
	h.files.ShutdownOnSignal(func(ctx context.Context) { endRequests(); _ = srv.Shutdown(ctx); stopHarnesses(); h.closeTerminals() }, samples.Close)

	log.Printf("host on %s (choose who you are at /choose)", *addr)
	if err := srv.ListenAndServe(); err != http.ErrServerClosed {
		stopHarnesses()
		log.Fatal(err)
	}
	select {} // the signal's handler ends the process once the storages are closed
}
