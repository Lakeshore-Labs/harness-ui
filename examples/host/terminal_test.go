package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// terminalAs is the person's terminal at /computer/terminal, and what it has been sent so far, read as it arrives.
func terminalAs(t *testing.T, h *host, person string, header http.Header) (*websocket.Conn, func(marker string) string, *http.Response, error) {
	t.Helper()
	mux := http.NewServeMux()
	h.routes(mux, agentStub)
	srv := httptest.NewServer(h.chosen(mux))
	t.Cleanup(srv.Close)
	if header == nil {
		header = http.Header{}
	}
	header.Set("Cookie", (&http.Cookie{Name: "person", Value: person}).String())
	conn, res, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/computer/terminal", header)
	if err != nil {
		return nil, nil, res, err
	}
	t.Cleanup(func() { conn.Close() })
	var mu sync.Mutex
	var got strings.Builder
	seen := 0
	go func() {
		for {
			_, msg, err := conn.ReadMessage()
			if err != nil {
				return
			}
			mu.Lock()
			got.Write(msg)
			mu.Unlock()
		}
	}()
	// expect waits for marker after what the last one matched, and answers what came before it.
	expect := func(marker string) string {
		t.Helper()
		for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
			mu.Lock()
			rest := got.String()[seen:]
			mu.Unlock()
			if i := strings.Index(rest, marker); i >= 0 {
				seen += i + len(marker)
				return rest[:i]
			}
		}
		mu.Lock()
		defer mu.Unlock()
		t.Fatalf("no %q in %q", marker, got.String()[seen:])
		return ""
	}
	return conn, expect, res, nil
}

func typeLine(t *testing.T, conn *websocket.Conn, line string) {
	t.Helper()
	if err := conn.WriteMessage(websocket.BinaryMessage, []byte(line+"\r")); err != nil {
		t.Fatal(err)
	}
}

// A person's terminal is a computer of theirs, in their home: a file it writes in ~/Desktop is one /storage/ lists
// in Home/Desktop, and so one the desktop shows.
func TestATerminalWritesThePersonsDesktop(t *testing.T) {
	h, do := desktopHost(t)
	t.Cleanup(h.closeTerminals)
	conn, expect, _, err := terminalAs(t, h, "maya", nil)
	if err != nil {
		t.Fatal(err)
	}
	expect("/home/maya\x1b[0m $ ")
	typeLine(t, conn, "cd ~/Desktop && echo hi > x")
	expect("\x1b]133;D;0\x07")
	if code, listing := do("PROPFIND", "/storage/dav/Home/Desktop/", "1"); code != http.StatusMultiStatus || !strings.Contains(listing, "<D:href>/storage/dav/Home/Desktop/x</D:href>") {
		t.Errorf("the desktop's listing (%d) has no x:\n%s", code, listing)
	}
}

// Maya's terminal is her computer, which has her home and not Sam's.
func TestATerminalCannotReadAnotherPersonsHome(t *testing.T) {
	h, _ := desktopHost(t)
	t.Cleanup(h.closeTerminals)
	if err := os.MkdirAll(filepath.Join(h.homes, "sam"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.homes, "sam", "secret.txt"), []byte("sams-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	conn, expect, _, err := terminalAs(t, h, "maya", nil)
	if err != nil {
		t.Fatal(err)
	}
	expect("$ ")
	typeLine(t, conn, "cat /home/sam/secret.txt ~/../sam/secret.txt ~/../../sam/secret.txt; ls /home; echo done")
	if out := expect("\r\ndone\r\n"); strings.Contains(out, "sams-secret") || strings.Contains(out, "sam\r\n") {
		t.Errorf("Maya's terminal reached Sam's home:\n%s", out)
	}
}

// The terminal is a person's, by the cookie, which another origin's page would send too: it refuses such a page.
func TestTheTerminalRefusesAnotherOrigin(t *testing.T) {
	h, _ := desktopHost(t)
	t.Cleanup(h.closeTerminals)
	for _, header := range []http.Header{{"Origin": {"https://elsewhere.example"}}, {"Sec-Fetch-Site": {"cross-site"}}} {
		if _, _, res, err := terminalAs(t, h, "maya", header); err == nil || res == nil || res.StatusCode != http.StatusForbidden {
			t.Errorf("%v: %v %+v", header, err, res)
		}
	}
}

// A person's terminal is their computer under their name: whoami answers them, not gbash's default.
func TestATerminalIsThePersons(t *testing.T) {
	h, _ := desktopHost(t)
	t.Cleanup(h.closeTerminals)
	conn, expect, _, err := terminalAs(t, h, "sam", nil)
	if err != nil {
		t.Fatal(err)
	}
	expect("$ ")
	typeLine(t, conn, "echo who=$(whoami)")
	if out := expect("\x1b]133;D;0\x07"); !strings.Contains(out, "who=sam") {
		t.Errorf("whoami in Sam's terminal:\n%q", out)
	}
}
