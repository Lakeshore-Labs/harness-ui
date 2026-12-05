package server

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sync"

	acp "github.com/coder/acp-go-sdk"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// GET /auth: the agent's initialize response, whose authMethods a page offers when the agent
// refuses until signed in (ACP auth_required: a 401 whose body is that error, or a run's RUN_ERROR
// code auth_required).
func authMethods(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	return reply(w, a.Initialized())
}

// signIns hold what the page answers on another request while a sign-in runs, by agent and id:
// the agent's elicitation/create (its answer's channel) and a terminal sign-in's stdin.
type signIns struct{ waiting sync.Map } // signInKey -> chan acp.CreateElicitationResponse | *io.PipeWriter

type signInKey struct {
	a  *agent.Agent
	id string
}

// POST /auth {methodId, _meta}: ACP authenticate. The response is a line for each of the agent's
// requests meanwhile, as JSON-RPC frames it, {"id", "method": "elicitation/create", "params"} (a
// link to open: Codex's device code; a form: pi-acp's code to paste), answered with POST
// /auth/elicitations/{id}, then authenticate's {"result"} or {"error"}. Leaving cancels it.
func (s *signIns) authenticate(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	var in acp.AuthenticateRequest
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		return errors.Join(agent.ErrBadInput, err)
	}
	asks := make(chan map[string]any) // to this goroutine, the response's only writer
	done := make(chan error, 1)
	go func() {
		done <- a.Authenticate(r.Context(), in, func(ctx context.Context, e acp.CreateElicitationRequest) acp.CreateElicitationResponse {
			key := signInKey{a, rand.Text()} // a form has no elicitationId (ACP)
			answer := make(chan acp.CreateElicitationResponse, 1)
			s.waiting.Store(key, answer)
			defer s.waiting.Delete(key)
			select {
			case asks <- map[string]any{"id": key.id, "method": acp.ClientMethodElicitationCreate, "params": e}:
			case <-r.Context().Done(): // the page left
			}
			select {
			case res := <-answer:
				return res
			case <-ctx.Done(): // the agent no longer asks
			case <-r.Context().Done():
			}
			return acp.CreateElicitationResponse{Cancel: &acp.CreateElicitationCancel{Action: "cancel"}}
		})
	}()
	send := lines(w)
	for {
		select {
		case ask := <-asks:
			send(ask)
		case err := <-done:
			end(send, err)
			return nil
		}
	}
}

// lines sends a message a line (newline-delimited JSON), each as soon as it is written.
func lines(w http.ResponseWriter) func(map[string]any) {
	w.Header().Set("Content-Type", "application/x-ndjson")
	flush := http.NewResponseController(w).Flush
	return func(m map[string]any) {
		json.NewEncoder(w).Encode(m)
		flush()
	}
}

// end sends a sign-in's end: {"result"}, or {"error"} (the agent's, or one with the failure).
func end(send func(map[string]any), err error) {
	e := (*acp.RequestError)(nil)
	switch {
	case err == nil:
		send(map[string]any{"result": struct{}{}})
		return
	case !errors.As(err, &e):
		e = &acp.RequestError{Code: -32603, Message: err.Error()}
	}
	send(map[string]any{"error": e})
}

// POST /auth/elicitations/{id} {action}: the user's answer (ACP elicitation response).
func (s *signIns) answer(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	var res acp.CreateElicitationResponse
	if err := json.NewDecoder(r.Body).Decode(&res); err != nil {
		return errors.Join(agent.ErrBadInput, err)
	}
	v, _ := s.waiting.LoadAndDelete(signInKey{a, r.PathValue("id")})
	answer, ok := v.(chan acp.CreateElicitationResponse)
	if !ok {
		http.NotFound(w, r) // nothing waits for it
		return nil
	}
	answer <- res
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// POST /auth/terminal {methodId}: run one of the agent's terminal sign-in methods with the host's
// command (agent.Options.TerminalLogin). The response is lines: {"id"} first, then {"output"} for
// what it prints as it prints it (a link to open, a prompt for a code), then its end as POST /auth's:
// result once it exits with status zero (ACP), else error. POST /auth/terminal/{id}/input {text}
// answers what it asks. Leaving stops it.
func (s *signIns) terminalLogin(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	var in struct{ MethodID string }
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		return errors.Join(agent.ErrBadInput, err)
	}
	key := signInKey{a, rand.Text()}
	stdin, input := io.Pipe()
	s.waiting.Store(key, input)
	defer s.waiting.Delete(key)
	defer input.Close()
	send := lines(w)
	send(map[string]any{"id": key.id})
	// Its output, then its end, all on this goroutine: os/exec writes stdout and stderr, one
	// comparable writer, from one goroutine, and Run returns after it.
	end(send, a.Login(r.Context(), in.MethodID, stdin, &output{send}))
	return nil
}

type output struct{ send func(map[string]any) }

func (o *output) Write(p []byte) (int, error) {
	o.send(map[string]any{"output": string(p)})
	return len(p), nil
}

// POST /auth/terminal/{id}/input {text}: a line to that terminal sign-in.
func (s *signIns) terminalInput(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	var in struct{ Text string }
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		return errors.Join(agent.ErrBadInput, err)
	}
	v, _ := s.waiting.Load(signInKey{a, r.PathValue("id")})
	input, ok := v.(*io.PipeWriter)
	if !ok {
		http.NotFound(w, r)
		return nil
	}
	if _, err := io.WriteString(input, in.Text+"\n"); errors.Is(err, io.ErrClosedPipe) {
		http.NotFound(w, r) // it just ended
		return nil
	} else if err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}
