// Package adapters defines and launches the local ACP adapters used by the examples.
package adapters

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"syscall"
	"time"

	"github.com/Lakeshore-Labs/harness-ui/agent"
	acp "github.com/coder/acp-go-sdk"
)

type Adapter struct {
	ID, Name string
	Command  []string
}

// All returns the adapters supported by the examples.
func All() []Adapter {
	return []Adapter{
		{"claude", "Claude Code", []string{"claude-agent-acp"}},
		{"codex", "Codex", []string{"codex-acp"}},
		{"pi", "Pi", []string{"openma-pi-acp"}},
		{"agy", "Antigravity", []string{"agy", "acp"}},
	}
}

type Process struct {
	Agent *agent.Agent
	cmd   *exec.Cmd
	stop  context.CancelFunc
}

// Wait waits for the ACP connection to close and reaps the adapter.
func (p *Process) Wait() error {
	<-p.Agent.Done()
	p.stop()
	return p.cmd.Wait()
}

// Start returns after the ACP handshake. The caller must call Wait once after a successful start.
func (a Adapter) Start(hostCtx context.Context, dir string, opts agent.Options) (*Process, error) {
	command := func(ctx context.Context, extra []string) *exec.Cmd {
		args := append(append([]string{}, a.Command[1:]...), extra...)
		cmd := exec.CommandContext(ctx, a.Command[0], args...)
		cmd.Dir = dir
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		cmd.Cancel = func() error {
			err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			if errors.Is(err, syscall.ESRCH) {
				return os.ErrProcessDone
			}
			return err
		}
		return cmd
	}
	opts.CwdFor, opts.Cwd = nil, dir
	opts.TerminalLogin = func(ctx context.Context, m acp.AuthMethodTerminalInline) *exec.Cmd {
		cmd := command(ctx, m.Args)
		cmd.Env = os.Environ()
		for k, v := range m.Env {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
		return cmd
	}
	child, stop := context.WithCancel(hostCtx)
	cmd := command(child, nil)
	cmd.Stderr = os.Stderr
	in, err := cmd.StdinPipe()
	if err != nil {
		stop()
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		stop()
		in.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		stop()
		in.Close()
		out.Close()
		return nil, err
	}
	initCtx, cancel := context.WithTimeout(child, 30*time.Second)
	defer cancel()
	connected, err := agent.New(initCtx, struct {
		io.Reader
		io.Writer
	}{out, in}, opts)
	if err != nil {
		stop()
		cmd.Wait()
		return nil, fmt.Errorf("initialize %s: %w", a.Name, err)
	}
	return &Process{Agent: connected, cmd: cmd, stop: stop}, nil
}
