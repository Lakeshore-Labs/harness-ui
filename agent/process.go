//go:build unix

package agent

import (
	"context"
	"io"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

// Process is a running ACP subprocess and its initialized Agent.
type Process struct {
	Agent *Agent

	cmd     *exec.Cmd
	in, out *os.File
	once    sync.Once
	err     error
}

// Start runs cmd in its own process group and initializes the agent over stdio.
// It sets cmd's stdin, stdout and process group. The caller configures the rest,
// including stderr. For a non-file stderr writer, WaitDelay defaults to two seconds.
// The context bounds initialization only (pass context.WithTimeout to cap slow
// handshakes). Call Close even if Agent.Done has closed. Do not call cmd.Wait.
func Start(ctx context.Context, cmd *exec.Cmd, opts Options) (*Process, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	stdin, in, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	out, stdout, err := os.Pipe()
	if err != nil {
		stdin.Close()
		in.Close()
		return nil, err
	}
	cmd.Stdin, cmd.Stdout = stdin, stdout
	var attr syscall.SysProcAttr
	if cmd.SysProcAttr != nil {
		attr = *cmd.SysProcAttr
	}
	// Setsid already creates a new process group and cannot be combined with setpgid.
	attr.Setpgid, attr.Pgid = !attr.Setsid, 0
	cmd.SysProcAttr = &attr
	// A detached helper can keep os/exec's stderr copy running after the
	// group is gone. Give it longer than the shutdown grace period.
	if _, file := cmd.Stderr.(*os.File); cmd.Stderr != nil && !file && cmd.WaitDelay == 0 {
		cmd.WaitDelay = 2 * time.Second
	}
	err = cmd.Start()
	stdin.Close()
	stdout.Close()
	if err != nil {
		in.Close()
		out.Close()
		return nil, err
	}

	a, err := New(ctx, struct {
		io.Reader
		io.Writer
	}{out, in}, opts)
	if err != nil {
		in.Close()
		out.Close()
		syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		cmd.Wait()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	return &Process{Agent: a, cmd: cmd, in: in, out: out}, nil
}

// Close disconnects the agent, sends SIGTERM to the process group and reaps the
// command. After one second it sends SIGKILL to any remaining group members.
// It returns the command's wait error, suppressing SIGTERM/SIGKILL only when
// Close initiated termination (a prior crash signal is preserved).
// Repeated calls return the same result.
func (p *Process) Close() error {
	p.once.Do(func() {
		alreadyDone := false
		select {
		case <-p.Agent.Done():
			alreadyDone = true
		default:
		}
		p.in.Close()
		p.out.Close()
		p.err = p.stop(alreadyDone)
	})
	return p.err
}

func (p *Process) stop(alreadyDone bool) error {
	// Signal before Wait can release the leader's PID for reuse.
	group := -p.cmd.Process.Pid
	syscall.Kill(group, syscall.SIGTERM)
	grace := time.NewTimer(time.Second)
	defer grace.Stop()
	poll := time.NewTicker(20 * time.Millisecond)
	defer poll.Stop()

	wait := make(chan error, 1)
	go func() { wait <- p.cmd.Wait() }()

	// Track whether the process group is already gone so a slow WaitDelay on
	// non-file Stderr cannot trigger a late SIGKILL against a recycled PGID.
	// Without cgroups, a tiny race remains between polls after the leader exits.
	var (
		err    error
		reaped bool
	)
	for {
		if !reaped {
			select {
			case err = <-wait:
				reaped = true
				if syscall.Kill(group, 0) != nil {
					goto done
				}
			case <-poll.C:
				if syscall.Kill(group, 0) != nil {
					err = <-wait
					goto done
				}
			case <-grace.C:
				if syscall.Kill(group, 0) == nil {
					syscall.Kill(group, syscall.SIGKILL)
				}
				err = <-wait
				goto done
			}
		} else {
			select {
			case <-poll.C:
				if syscall.Kill(group, 0) != nil {
					goto done
				}
			case <-grace.C:
				if syscall.Kill(group, 0) == nil {
					syscall.Kill(group, syscall.SIGKILL)
				}
				goto done
			}
		}
	}
done:
	if !alreadyDone {
		if exit, ok := err.(*exec.ExitError); ok {
			switch exit.Sys().(syscall.WaitStatus).Signal() {
			case syscall.SIGTERM, syscall.SIGKILL:
				return nil
			}
		}
	}
	return err
}
