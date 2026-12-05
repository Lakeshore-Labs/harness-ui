package main

import (
	"context"
	"os"
	"testing"

	acp "github.com/coder/acp-go-sdk"
)

// A command runs to its end; its output and exit code are read back, cut to the byte limit.
func TestLocalTerminal(t *testing.T) {
	ctx := context.Background()
	l := &localTerminals{cwd: t.TempDir(), all: map[acp.TerminalId]*terminal{}}
	limit := int64(3)
	c, err := l.CreateTerminal(ctx, acp.CreateTerminalRequest{Command: "sh", Args: []string{"-c", "printf hello; exit 3"}, OutputByteLimit: &limit})
	if err != nil {
		t.Fatal(err)
	}
	w, err := l.WaitForTerminalExit(ctx, acp.WaitForTerminalExitRequest{TerminalId: c.TerminalId})
	if err != nil || w.ExitCode == nil || *w.ExitCode != 3 {
		t.Fatalf("exit %+v, %v", w, err)
	}
	o, _ := l.TerminalOutput(ctx, acp.TerminalOutputRequest{TerminalId: c.TerminalId})
	if o.Output != "llo" || !o.Truncated {
		t.Errorf("output %q truncated %v, want the last 3 bytes", o.Output, o.Truncated)
	}
	if _, err := l.ReleaseTerminal(ctx, acp.ReleaseTerminalRequest{TerminalId: c.TerminalId}); err != nil {
		t.Fatal(err)
	}
}

// Truncation keeps whole characters.
func TestLocalTerminalBoundary(t *testing.T) {
	term := &terminal{limit: 3}
	term.Write([]byte("aé€")) // a (1 byte), é (2), € (3): the last 3 bytes are €
	if got := string(term.out); got != "€" {
		t.Errorf("kept %q", got)
	}
	term = &terminal{limit: 4}
	term.Write([]byte("aé€")) // last 4 bytes start inside é: only € is whole
	if got := string(term.out); got != "€" {
		t.Errorf("kept %q", got)
	}
}

// A kill ends what the command started too, so waiting for it returns.
func TestLocalTerminalKillGroup(t *testing.T) {
	ctx := context.Background()
	l := &localTerminals{cwd: t.TempDir(), all: map[acp.TerminalId]*terminal{}}
	c, err := l.CreateTerminal(ctx, acp.CreateTerminalRequest{Command: "sh", Args: []string{"-c", "sleep 300"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := l.KillTerminal(ctx, acp.KillTerminalRequest{TerminalId: c.TerminalId}); err != nil {
		t.Fatal(err)
	}
	if w, err := l.WaitForTerminalExit(ctx, acp.WaitForTerminalExitRequest{TerminalId: c.TerminalId}); err != nil || w.Signal == nil {
		t.Errorf("exit %+v, %v: want killed", w, err)
	}
}

// A limit is clamped to the file, a negative one refused.
func TestLocalReadLimit(t *testing.T) {
	path := t.TempDir() + "/f"
	os.WriteFile(path, []byte("a\nb\nc\n"), 0o644)
	big, neg, line := int64(1<<62), int64(-1), int64(2)
	r, err := localFiles{}.ReadTextFile(context.Background(), acp.ReadTextFileRequest{Path: path, Line: &line, Limit: &big})
	if err != nil || r.Content != "b\nc\n" {
		t.Errorf("big limit: %q, %v", r.Content, err)
	}
	if _, err := (localFiles{}).ReadTextFile(context.Background(), acp.ReadTextFileRequest{Path: path, Limit: &neg}); err == nil {
		t.Error("negative limit: no error")
	}
}

// Output read while a character is still arriving leaves that character out.
func TestLocalOutputPartialRune(t *testing.T) {
	l := &localTerminals{all: map[acp.TerminalId]*terminal{"t": {done: make(chan struct{})}}}
	l.all["t"].Write([]byte("a€")[:3]) // "a" and 2 of €'s 3 bytes
	o, _ := l.TerminalOutput(context.Background(), acp.TerminalOutputRequest{TerminalId: "t"})
	if o.Output != "a" {
		t.Errorf("output %q", o.Output)
	}
}
