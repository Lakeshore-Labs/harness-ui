package agent

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"time"

	acp "github.com/coder/acp-go-sdk"
)

// AuthRequired reports whether err is the agent's refusal until it is signed in (ACP
// auth_required, -32000), which a client answers by offering the agent's authMethods and
// retrying (ACP authentication; Zed's conversation_view handle_auth_required).
func AuthRequired(err error) bool {
	var e *acp.RequestError
	return errors.As(err, &e) && e.Code == authRequiredCode
}

var authRequiredCode = acp.NewAuthRequired(nil).Code

// Authenticate signs the agent in with one of the methods it advertises
// (Initialized().AuthMethods): ACP authenticate. What the agent asks the user meanwhile, an
// elicitation tied to this request rather than a session (a link to open: Codex's ChatGPT device
// code; a form: pi-acp's code to paste), goes to ask, and its answer back to the agent. One runs
// at a time.
func (a *Agent) Authenticate(ctx context.Context, r acp.AuthenticateRequest, ask func(context.Context, acp.CreateElicitationRequest) acp.CreateElicitationResponse) error {
	for _, m := range a.init.AuthMethods {
		if m.Terminal != nil && m.Terminal.Id == r.MethodId {
			return errors.Join(ErrBadInput, errors.New("a terminal sign-in is never authenticate (ACP): run it with Login"))
		}
	}
	if !a.ask.CompareAndSwap(nil, &ask) {
		return errors.New("another sign-in is running") // its asks couldn't be told from this one's
	}
	defer a.ask.Store(nil)
	_, err := a.conn.Authenticate(ctx, r)
	return err
}

// requestElicitation answers an elicitation tied to a request (not a session) with the running
// sign-in's ask.
func (a *Agent) requestElicitation(ctx context.Context, r acp.CreateElicitationRequest) (acp.CreateElicitationResponse, error) {
	ask := a.ask.Load()
	if ask == nil {
		return acp.CreateElicitationResponse{}, acp.NewMethodNotFound("elicitation/create outside a session or sign-in")
	}
	return (*ask)(ctx, r), nil
}

// Login runs one of the agent's terminal sign-in methods with the host's command
// (Options.TerminalLogin), with in as its stdin and its output to out. ACP: the client runs it,
// never authenticate, and exit status zero is signed in (nil).
func (a *Agent) Login(ctx context.Context, methodID string, in io.Reader, out io.Writer) error {
	for _, m := range a.init.AuthMethods {
		if m.Terminal != nil && string(m.Terminal.Id) == methodID && a.opts.TerminalLogin != nil {
			cmd := a.opts.TerminalLogin(ctx, *m.Terminal)
			cmd.Stdout, cmd.Stderr = out, out
			// A pipe, not cmd.Stdin = in: Run would wait for in to end even after the command exited.
			stdin, err := cmd.StdinPipe()
			if err != nil {
				return err
			}
			go io.Copy(stdin, in) // ends when in does
			// Exited, it ends even while a process it started (a browser) still holds its output.
			cmd.WaitDelay = time.Second
			if err := cmd.Run(); err != nil && !(errors.Is(err, exec.ErrWaitDelay) && cmd.ProcessState.Success()) {
				return err
			}
			// The login was another process: ask the agent to read it again (ACP auth/status), without
			// waiting, as Zed's refresh_auth_status does after one. Claude reads it then, not at the
			// start of the next turn (which that turn would fail).
			if a.init.AgentCapabilities.Auth.Status != nil {
				go a.conn.UnstableAuthStatus(context.WithoutCancel(ctx), acp.UnstableAuthStatusRequest{})
			}
			return nil
		}
	}
	return errors.Join(ErrBadInput, fmt.Errorf("no terminal sign-in %q", methodID))
}
