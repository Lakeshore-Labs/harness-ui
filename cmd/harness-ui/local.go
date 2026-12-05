package main

// Development only: files and terminals on this machine, for harness-ui's -local flag (a real host
// answers these in its sandbox). Not part of the library.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"unicode/utf8"

	acp "github.com/coder/acp-go-sdk"
)

type localFiles struct{}

func (localFiles) ReadTextFile(_ context.Context, r acp.ReadTextFileRequest) (acp.ReadTextFileResponse, error) {
	b, err := os.ReadFile(r.Path)
	if err != nil {
		return acp.ReadTextFileResponse{}, err
	}
	lines := strings.SplitAfter(string(b), "\n")
	from := 0
	if r.Line != nil {
		from = min(max(int(*r.Line)-1, 0), len(lines)) // 1-based
	}
	to := len(lines)
	if r.Limit != nil {
		if *r.Limit < 0 {
			return acp.ReadTextFileResponse{}, fmt.Errorf("negative limit %d", *r.Limit)
		}
		to = from + int(min(*r.Limit, int64(to-from)))
	}
	return acp.ReadTextFileResponse{Content: strings.Join(lines[from:to], "")}, nil
}

func (localFiles) WriteTextFile(_ context.Context, r acp.WriteTextFileRequest) (acp.WriteTextFileResponse, error) {
	return acp.WriteTextFileResponse{}, os.WriteFile(r.Path, []byte(r.Content), 0o644)
}

type localTerminals struct {
	cwd string
	mu  sync.Mutex
	n   int
	all map[acp.TerminalId]*terminal
}

type terminal struct {
	cmd       *exec.Cmd
	limit     int // bytes kept, from the end (0: all)
	mu        sync.Mutex
	out       []byte
	truncated bool
	exit      *acp.TerminalExitStatus
	done      chan struct{}
}

func (t *terminal) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.out = append(t.out, p...)
	if t.limit > 0 && len(t.out) > t.limit {
		t.out, t.truncated = t.out[len(t.out)-t.limit:], true
		for len(t.out) > 0 && !utf8.RuneStart(t.out[0]) { // ACP: cut at a character boundary
			t.out = t.out[1:]
		}
	}
	return len(p), nil
}

func (l *localTerminals) get(id acp.TerminalId) (*terminal, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if t := l.all[id]; t != nil {
		return t, nil
	}
	return nil, fmt.Errorf("no terminal %s", id)
}

func (l *localTerminals) CreateTerminal(_ context.Context, r acp.CreateTerminalRequest) (acp.CreateTerminalResponse, error) {
	cmd := exec.Command(r.Command, r.Args...)
	cmd.Dir = l.cwd
	if r.Cwd != nil {
		cmd.Dir = *r.Cwd
	}
	cmd.Env = os.Environ()
	for _, e := range r.Env {
		cmd.Env = append(cmd.Env, e.Name+"="+e.Value)
	}
	t := &terminal{cmd: cmd, done: make(chan struct{})}
	if r.OutputByteLimit != nil {
		t.limit = int(*r.OutputByteLimit)
	}
	cmd.Stdout, cmd.Stderr = t, t
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true} // its own group: a kill ends what it started too
	if err := cmd.Start(); err != nil {
		return acp.CreateTerminalResponse{}, err
	}
	go func() {
		err := cmd.Wait()
		status := &acp.TerminalExitStatus{}
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			if ws, ok := exit.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
				sig := ws.Signal().String()
				status.Signal = &sig
			}
		}
		if code := int64(cmd.ProcessState.ExitCode()); code >= 0 {
			status.ExitCode = &code
		}
		t.mu.Lock()
		t.exit = status
		t.mu.Unlock()
		close(t.done)
	}()
	l.mu.Lock()
	defer l.mu.Unlock()
	l.n++
	id := acp.TerminalId(fmt.Sprintf("term-%d", l.n))
	l.all[id] = t
	return acp.CreateTerminalResponse{TerminalId: id}, nil
}

func (l *localTerminals) TerminalOutput(_ context.Context, r acp.TerminalOutputRequest) (acp.TerminalOutputResponse, error) {
	t, err := l.get(r.TerminalId)
	if err != nil {
		return acp.TerminalOutputResponse{}, err
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	out := t.out
	for i := len(out) - 1; i >= max(len(out)-utf8.UTFMax, 0); i-- { // a last character still arriving
		if utf8.RuneStart(out[i]) {
			if !utf8.FullRune(out[i:]) {
				out = out[:i]
			}
			break
		}
	}
	return acp.TerminalOutputResponse{Output: string(out), Truncated: t.truncated, ExitStatus: t.exit}, nil
}

func (l *localTerminals) WaitForTerminalExit(ctx context.Context, r acp.WaitForTerminalExitRequest) (acp.WaitForTerminalExitResponse, error) {
	t, err := l.get(r.TerminalId)
	if err != nil {
		return acp.WaitForTerminalExitResponse{}, err
	}
	select {
	case <-t.done:
	case <-ctx.Done():
		return acp.WaitForTerminalExitResponse{}, ctx.Err()
	}
	return acp.WaitForTerminalExitResponse{ExitCode: t.exit.ExitCode, Signal: t.exit.Signal}, nil
}

func (l *localTerminals) KillTerminal(_ context.Context, r acp.KillTerminalRequest) (acp.KillTerminalResponse, error) {
	t, err := l.get(r.TerminalId)
	if err != nil {
		return acp.KillTerminalResponse{}, err
	}
	select {
	case <-t.done: // already exited
	default:
		_ = syscall.Kill(-t.cmd.Process.Pid, syscall.SIGKILL)
	}
	return acp.KillTerminalResponse{}, nil
}

func (l *localTerminals) ReleaseTerminal(ctx context.Context, r acp.ReleaseTerminalRequest) (acp.ReleaseTerminalResponse, error) {
	if _, err := l.KillTerminal(ctx, acp.KillTerminalRequest{SessionId: r.SessionId, TerminalId: r.TerminalId}); err != nil {
		return acp.ReleaseTerminalResponse{}, err
	}
	l.mu.Lock()
	delete(l.all, r.TerminalId)
	l.mu.Unlock()
	return acp.ReleaseTerminalResponse{}, nil
}
