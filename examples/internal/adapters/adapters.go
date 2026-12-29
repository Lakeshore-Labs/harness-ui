// Package adapters defines and launches the local ACP adapters used by the examples.
package adapters

import (
	"context"
	"errors"
	"fmt"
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
	Agent   *agent.Agent
	process *agent.Process
	stop    func() bool
}

// Wait waits for the ACP connection to close and reaps the adapter.
func (p *Process) Wait() error {
	<-p.Agent.Done()
	p.stop()
	return p.process.Close()
}

// Start returns after the ACP handshake. The caller must call Wait once after a successful start.
func (a Adapter) Start(hostCtx context.Context, dir string, opts agent.Options) (*Process, error) {
	opts.CwdFor, opts.Cwd = nil, dir
	opts.TerminalLogin = func(ctx context.Context, m acp.AuthMethodTerminalInline) *exec.Cmd {
		args := append(append([]string{}, a.Command[1:]...), m.Args...)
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
		cmd.Env = os.Environ()
		for k, v := range m.Env {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
		return cmd
	}
	cmd := exec.Command(a.Command[0], a.Command[1:]...)
	cmd.Dir, cmd.Stderr = dir, os.Stderr
	initCtx, cancel := context.WithTimeout(hostCtx, 30*time.Second)
	defer cancel()
	p, err := agent.Start(initCtx, cmd, opts)
	if err != nil {
		return nil, fmt.Errorf("initialize %s: %w", a.Name, err)
	}
	stop := context.AfterFunc(hostCtx, func() { p.Close() })
	return &Process{Agent: p.Agent, process: p, stop: stop}, nil
}
