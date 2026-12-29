//go:build unix

package agent

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"syscall"
	"testing"
	"time"

	acp "github.com/coder/acp-go-sdk"
)

const initialize = `
read -r request
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}'
`

func TestProcess(t *testing.T) {
	cmd := exec.Command("sh", "-c", initialize+`
read -r request
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s"}}'
read -r request
echo '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
`)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	p, err := Start(ctx, cmd, Options{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	cancel() // the handshake context is done, but the agent is still usable
	id, err := p.Agent.NewThread(t.Context(), Open{})
	if err != nil || id != "s" {
		t.Fatalf("new thread: %q, %v", id, err)
	}
	resp, err := p.Agent.Conn().Prompt(t.Context(), acp.PromptRequest{SessionId: "s", Prompt: []acp.ContentBlock{acp.TextBlock("hi")}})
	if err != nil || resp.StopReason != acp.StopReasonEndTurn {
		t.Fatalf("last response before exit: %+v, %v", resp, err)
	}
	select {
	case <-p.Agent.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("no EOF after exit")
	}
	for range 2 {
		if err := p.Close(); err != nil {
			t.Fatal(err)
		}
	}
	if cmd.ProcessState == nil || !cmd.ProcessState.Success() {
		t.Fatalf("not reaped successfully: %v", cmd.ProcessState)
	}
}

func TestProcessFailedStart(t *testing.T) {
	for _, tt := range []struct {
		name, script string
		want         error
	}{
		{"timeout", "exec sleep 30", context.DeadlineExceeded},
		{"unsupported", initialize + "exec sleep 30", ErrUnsupported},
	} {
		t.Run(tt.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			cmd := exec.Command("sh", "-c", tt.script)
			p, err := Start(ctx, cmd, Options{AdditionalDirectories: []string{t.TempDir()}})
			if p != nil {
				p.Close()
				t.Fatal("unexpected success")
			}
			if !errors.Is(err, tt.want) || cmd.ProcessState == nil {
				t.Fatalf("got %v, state %v, want %v and a reaped child", err, cmd.ProcessState, tt.want)
			}
		})
	}
}

func TestProcessCloseDescendant(t *testing.T) {
	// Only the descendant keeps fd 3. EOF proves it is gone even if its new parent
	// hasn't reaped it yet. It ignores TERM before announcing readiness.
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	defer w.Close()
	cmd := exec.Command("sh", "-c", `
(trap '' TERM; printf x >&3; exec sleep 30) >/dev/null &
`+initialize)
	cmd.ExtraFiles = []*os.File{w}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	p, err := Start(ctx, cmd, Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	w.Close()
	if err := r.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadFull(r, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	select {
	case <-p.Agent.Done():
	case <-ctx.Done():
		t.Fatal("leader didn't exit")
	}
	if err := p.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Read(make([]byte, 1)); err != io.EOF {
		syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		t.Fatalf("descendant still holds the pipe: %v", err)
	}
}

func TestProcessConcurrentClose(t *testing.T) {
	// A new session already gives the command its own process group.
	cmd := exec.Command("sh", "-c", "trap '' TERM\n"+initialize+"exec sleep 30")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	p, err := Start(t.Context(), cmd, Options{})
	if err != nil {
		t.Fatal(err)
	}
	results := make(chan error, 2)
	for range 2 {
		go func() { results <- p.Close() }()
	}
	for range 2 {
		select {
		case err := <-results:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(5 * time.Second):
			cmd.Process.Kill()
			t.Fatal("Close did not escalate past SIGTERM")
		}
	}
	if cmd.ProcessState == nil || cmd.ProcessState.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
		t.Fatalf("want leader reaped after SIGKILL, got %v", cmd.ProcessState)
	}
}

func TestProcessInheritedStderr(t *testing.T) {
	if _, err := exec.LookPath("setsid"); err != nil {
		t.Skip("needs setsid")
	}
	// A detached helper holds stderr until the test closes fd 3's writer.
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	defer w.Close()
	cmd := exec.Command("sh", "-c", `
read -r request
setsid sh -c 'echo "$1"; exec >/dev/null; read -r line <&3' sh '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}' &
`)
	cmd.ExtraFiles = []*os.File{r}
	cmd.Stderr = io.Discard
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	p, err := Start(ctx, cmd, Options{})
	if err != nil {
		t.Fatal(err)
	}
	stop := context.AfterFunc(ctx, func() { w.Close() }) // release it even if Close hangs
	defer stop()
	<-p.Agent.Done()
	if err := p.Close(); !errors.Is(err, exec.ErrWaitDelay) {
		t.Fatalf("got %v, want stderr timeout", err)
	}
}

func TestProcessCrashSignalPreserved(t *testing.T) {
	cmd := exec.Command("sh", "-c", initialize+"exec sleep 30")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	p, err := Start(ctx, cmd, Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	if err := syscall.Kill(cmd.Process.Pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	select {
	case <-p.Agent.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("agent did not close after crash")
	}
	err = p.Close()
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
		t.Fatalf("got %v, want SIGKILL ExitError preserved", err)
	}
}
