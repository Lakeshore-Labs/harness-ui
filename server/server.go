// Package server serves an agent.Agent over HTTP (AG-UI over SSE). It only maps routes to the
// agent's operations: Handler's /threads routes are for clients that list, restore and rejoin
// threads (assistant-ui's durable threads), whose runs (POST /threads/{id}/runs) outlive their
// request; AGUI is a plain AG-UI endpoint (leaving a run stops it), mounted where the host wants.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"iter"
	"log/slog"
	"net/http"

	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/events"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/core/types"
	"github.com/ag-ui-protocol/ag-ui/sdks/community/go/pkg/encoding/sse"
	acp "github.com/coder/acp-go-sdk"

	"github.com/Lakeshore-Labs/harness-ui/agent"
)

// ErrForbidden from resolve answers 403; any other resolve error answers 503.
var ErrForbidden = errors.New("forbidden")

// Threads is the host's record of who has which thread, for a server several users share, with
// the caller in the request's ctx: what only the library knows (the agent's new ids, a delete
// done). Any may be nil: the agent's own list (session/list), all threads allowed, nothing recorded.
type Threads struct {
	// List is the caller's threads, newest first (GET /threads); Running is filled in here.
	List func(ctx context.Context) ([]agent.Summary, error)
	// Allow reports whether the caller in ctx may access threadID on any thread-scoped route.
	// Returning false answers 403; a non-nil error answers 503. Nil allows every thread.
	Allow func(ctx context.Context, threadID string) (bool, error)
	// Created records a thread just made for the caller (POST /threads, fork). An error deletes the
	// thread (closes it, for an agent that can't delete) and fails the request: its id may already be
	// in the host's record for someone else, the likeliest reason recording it fails.
	Created func(ctx context.Context, threadID string) error
	// Deleted forgets a thread the agent has deleted (DELETE /threads/{id}). The thread is gone
	// either way: an error is logged and the request still succeeds.
	Deleted func(ctx context.Context, threadID string) error
	// Delete, when set, handles DELETE /threads/{id} instead of calling agent.Delete + Deleted.
	// It receives remove, which deletes the thread in the agent, so the host can coordinate
	// removing its own record and propagate errors (such as ErrForbidden, agent.ErrBusy, or
	// agent.ErrUnknownThread) back to the caller.
	Delete func(ctx context.Context, threadID string, remove func(context.Context) error) error
}

// Handler serves the agent that resolve picks for a request (the host's choice: by user,
// workspace...), with threads the host's record of them (Threads{} for none), including
// the /auth/* routes for agent sign-in.
func Handler(resolve func(*http.Request) (*agent.Agent, error), threads Threads) http.Handler {
	mux := threadsMux(resolve, threads)
	with := func(f func(*agent.Agent, http.ResponseWriter, *http.Request) error) http.HandlerFunc {
		return serve(resolve, f)
	}
	var links signIns
	mux.HandleFunc("GET /auth", with(authMethods))
	mux.HandleFunc("POST /auth", with(links.authenticate))
	mux.HandleFunc("POST /auth/elicitations/{id}", with(links.answer))
	mux.HandleFunc("POST /auth/terminal", with(links.terminalLogin))
	mux.HandleFunc("POST /auth/terminal/{id}/input", with(links.terminalInput))
	return mux
}

// ThreadsHandler serves only the thread, capabilities, and options routes (without /auth/*),
// for hosts that manage agent credentials server-side.
func ThreadsHandler(resolve func(*http.Request) (*agent.Agent, error), threads Threads) http.Handler {
	return threadsMux(resolve, threads)
}

func threadsMux(resolve func(*http.Request) (*agent.Agent, error), threads Threads) *http.ServeMux {
	mux := http.NewServeMux()
	with := func(f func(*agent.Agent, http.ResponseWriter, *http.Request) error) http.HandlerFunc {
		return serve(resolve, f)
	}
	withThread := func(f func(*agent.Agent, http.ResponseWriter, *http.Request) error) http.HandlerFunc {
		next := with(f)
		return func(w http.ResponseWriter, r *http.Request) {
			// Authorize before resolving/starting the agent engine.
			if threads.Allow != nil {
				ok, err := threads.Allow(r.Context(), r.PathValue("id"))
				if err != nil {
					http.Error(w, err.Error(), http.StatusServiceUnavailable)
					return
				}
				if !ok {
					http.Error(w, ErrForbidden.Error(), http.StatusForbidden)
					return
				}
			}
			next(w, r)
		}
	}
	mux.HandleFunc("POST /threads", with(threads.newThread))
	mux.HandleFunc("GET /capabilities", with(capabilities))
	mux.HandleFunc("GET /options", with(options))
	mux.HandleFunc("GET /threads", with(threads.listThreads))
	mux.HandleFunc("GET /threads/{id}", withThread(getThread))
	mux.HandleFunc("POST /threads/{id}", withThread(getThread)) // with the page's tools and instructions, for its first load
	mux.HandleFunc("GET /threads/{id}/stream", withThread(stream))
	mux.HandleFunc("GET /threads/{id}/state", withThread(state))
	mux.HandleFunc("POST /threads/{id}/state", withThread(state)) // with the page's tools and instructions, for its first load
	mux.HandleFunc("POST /threads/{id}/runs", withThread(runThread))
	mux.HandleFunc("POST /threads/{id}/cancel", withThread(cancel))
	mux.HandleFunc("POST /threads/{id}/steer", withThread(steer))
	mux.HandleFunc("POST /threads/{id}/fork", withThread(threads.fork))
	mux.HandleFunc("POST /threads/{id}/title", withThread(rename))
	mux.HandleFunc("DELETE /threads/{id}", withThread(threads.deleteThread))
	mux.HandleFunc("POST /threads/{id}/mcp-apps", withThread(mcpApps))
	return mux
}

// AGUI is a plain AG-UI endpoint, for any AG-UI client (HttpAgent, CopilotKit): a POSTed
// RunAgentInput runs in the ACP session its state.sessionId names (every state snapshot carries
// it), or a new one, and its events stream back; closing the request stops the run. The host
// mounts it at a path of its choosing, as AG-UI's server integrations take one. A run names its
// thread and session in its body, so a host that checks ownership by path doesn't mount it.
func AGUI(resolve func(*http.Request) (*agent.Agent, error)) http.Handler {
	run := serve(resolve, run)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		run(w, r)
	})
}

// serve answers a request with f on the agent resolve picks, an error as its status.
func serve(resolve func(*http.Request) (*agent.Agent, error), f func(*agent.Agent, http.ResponseWriter, *http.Request) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		a, err := resolve(r)
		if err != nil {
			code := http.StatusServiceUnavailable
			if errors.Is(err, ErrForbidden) {
				code = http.StatusForbidden
			}
			http.Error(w, err.Error(), code)
			return
		}
		err = f(a, w, r)
		if e := (*acp.RequestError)(nil); agent.AuthRequired(err) && errors.As(err, &e) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			json.NewEncoder(w).Encode(e) // ACP's own error, which the page tells from the host's 401
		} else if err != nil {
			http.Error(w, err.Error(), status(err))
		}
	}
}

func status(err error) int {
	switch {
	case agent.AuthRequired(err): // ACP auth_required: the page offers the agent's sign-in (GET /auth)
		return http.StatusUnauthorized
	case errors.Is(err, ErrForbidden):
		return http.StatusForbidden
	case errors.Is(err, agent.ErrUnknownThread):
		return http.StatusNotFound
	case errors.Is(err, agent.ErrBusy), errors.Is(err, agent.ErrTurn):
		return http.StatusConflict
	case errors.Is(err, agent.ErrBadInput):
		return http.StatusBadRequest
	case errors.Is(err, agent.ErrUnsupported):
		return http.StatusNotImplemented
	}
	return http.StatusServiceUnavailable
}

// opened reads what a request that may open a thread's session brings, {tools, system}: the
// page's tools (AG-UI tools) and instructions (text), which the session gets when it starts or
// loads.
func opened(r *http.Request) (agent.Open, error) {
	var in agent.Open
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil && !errors.Is(err, io.EOF) {
		return in, errors.Join(agent.ErrBadInput, err)
	}
	return in, nil
}

// GET /options: the config options a new thread would start with (ACP session/options):
// {configOptions}, which a page shows before its first message makes the thread, and sends back
// with POST /threads. 501 when the agent can't say.
func options(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	o, err := a.Options(r.Context())
	if err != nil {
		return err
	}
	return reply(w, map[string]any{"configOptions": o})
}

// POST /threads [{tools, system, configOptions}]: a new thread (ACP session) with the page's tools
// and instructions, starting with the config options' values (GET /options, as the page set them); {id}.
func (t Threads) newThread(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	o, err := opened(r)
	if err != nil {
		return err
	}
	id, err := a.NewThread(r.Context(), o)
	return t.created(a, w, r, id, err)
}

// created records a new thread with the host and answers {id}; an error deletes it.
func (t Threads) created(a *agent.Agent, w http.ResponseWriter, r *http.Request, id string, err error) error {
	if err == nil && t.Created != nil {
		if err = t.Created(r.Context(), id); err != nil {
			ctx := context.WithoutCancel(r.Context())
			if a.Delete(ctx, id) != nil {
				a.Close(ctx, id)
			}
		}
	}
	if err != nil {
		return err
	}
	return reply(w, map[string]string{"id": id})
}

// POST /threads/{id}/fork: a new thread with a copy of the thread's conversation (ACP
// session/fork); {id}.
func (t Threads) fork(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	id, err := a.Fork(r.Context(), r.PathValue("id"))
	return t.created(a, w, r, id, err)
}

// GET /capabilities: what the agent declares about itself (AG-UI's AgentCapabilities), which the
// page's agent returns from getCapabilities().
func capabilities(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	return reply(w, a.Capabilities())
}

// GET /threads: [{id, title, running, updatedAt}], newest first.
func (t Threads) listThreads(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	if t.List == nil {
		list, err := a.Threads(r.Context())
		if err != nil {
			return err
		}
		return reply(w, list)
	}
	list, err := t.List(r.Context())
	if err != nil {
		return err
	}
	for i := range list {
		list[i].Running = a.Running(list[i].ID)
	}
	return reply(w, list)
}

// GET|POST [{tools, system}] /threads/{id}: {id, messages, running, runId, state}.
func getThread(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	o, err := opened(r)
	if err != nil {
		return err
	}
	t, err := a.Thread(r.Context(), r.PathValue("id"), o)
	if err != nil {
		return err
	}
	return reply(w, t)
}

// GET /threads/{id}/stream: the current run from its first event, following it live.
func stream(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	es, err := a.Connect(r.Context(), r.PathValue("id"))
	if errors.Is(err, agent.ErrNoRun) {
		w.WriteHeader(http.StatusNoContent)
		return nil
	}
	if err != nil {
		return err
	}
	stopUnsent(a, r, writeSSE(w, r, es))
	return nil
}

// GET|POST [{tools, system}] /threads/{id}/state: the thread's state now, then each change, also between runs.
func state(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	o, err := opened(r)
	if err != nil {
		return err
	}
	es, err := a.State(r.Context(), r.PathValue("id"), o)
	if err != nil {
		return err
	}
	writeSSE(w, r, es)
	return nil
}

// POST /threads/{id}/cancel?run=: cancel the turn (only run's, when given).
func cancel(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	if _, err := a.Abort(r.Context(), r.PathValue("id"), r.URL.Query().Get("run")); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// POST /threads/{id}/steer {messages: [user message]}: send the message into the running turn:
// {steered: true}, or {steered: false} when no turn is running (send it as a run instead).
func steer(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	var in types.RunAgentInput
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		return errors.Join(agent.ErrBadInput, err)
	}
	steered, err := a.Steer(r.Context(), r.PathValue("id"), in)
	if err != nil {
		return err
	}
	return reply(w, map[string]bool{"steered": steered})
}

// POST /threads/{id}/title {title}: rename the thread.
func rename(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	var body struct{ Title string }
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		return errors.Join(agent.ErrBadInput, err)
	}
	if err := a.Rename(r.Context(), r.PathValue("id"), body.Title); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// DELETE /threads/{id}: delete the thread in the harness.
func (t Threads) deleteThread(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	id := r.PathValue("id")
	if t.Delete != nil {
		if err := t.Delete(r.Context(), id, func(ctx context.Context) error {
			return a.Delete(ctx, id)
		}); err != nil {
			return err
		}
		w.WriteHeader(http.StatusNoContent)
		return nil
	}
	if err := a.Delete(r.Context(), id); err != nil {
		return err
	}
	if t.Deleted != nil {
		if err := t.Deleted(r.Context(), id); err != nil {
			slog.Warn("harness-ui: the host did not forget a deleted thread", "thread", id, "err", err)
		}
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// run starts a run (AG-UI RunAgentInput) and streams its events; leaving stops it (AGUI), and so
// does the request's end when an event could not be sent.
func run(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	_, err := runWith(w, r, func(in types.RunAgentInput) (iter.Seq[events.Event], error) { return a.Run(r.Context(), in) })
	return err
}

// POST /threads/{id}/runs: start a run on the thread; leaving only detaches (rejoin: /stream).
func runThread(a *agent.Agent, w http.ResponseWriter, r *http.Request) error {
	unsent, err := runWith(w, r, func(in types.RunAgentInput) (iter.Seq[events.Event], error) {
		return a.RunThread(r.Context(), r.PathValue("id"), in)
	})
	stopUnsent(a, r, unsent)
	return err
}

// runWith starts a run and streams its events; unsent is writeSSE's.
func runWith(w http.ResponseWriter, r *http.Request, start func(types.RunAgentInput) (iter.Seq[events.Event], error)) (unsent string, err error) {
	var in types.RunAgentInput
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		return "", errors.Join(agent.ErrBadInput, err)
	}
	es, err := start(in)
	if err != nil {
		return "", err
	}
	return writeSSE(w, r, es), nil
}

// stopUnsent cancels the turn of the thread's run whose page was told it failed (writeSSE's
// unsent, "" for none), as Stop does: the run is over for the page, which could not be shown what
// the turn does next, nor answer what it asks.
func stopUnsent(a *agent.Agent, r *http.Request, unsent string) {
	if unsent == "" {
		return
	}
	if _, err := a.Abort(context.WithoutCancel(r.Context()), r.PathValue("id"), unsent); err != nil {
		slog.Error("harness-ui: the turn of a run that could not be sent was not cancelled", "thread", r.PathValue("id"), "run", unsent, "err", err)
	}
}

// writeSSE streams events to the reader until they end or the reader leaves. An event of a run that
// can't be encoded ends the run for the reader: RUN_ERROR in its place (AG-UI: a failure after the
// stream opens travels in-stream), as AG-UI's ADK integration sends it (endpoint.py,
// ENCODING_ERROR). unsent is then the run's id, else "". The state stream is no run: it just ends,
// and its reader reconnects.
func writeSSE(w http.ResponseWriter, r *http.Request, es iter.Seq[events.Event]) (unsent string) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	out := sse.NewSSEWriter().WithLogger(slog.New(slog.DiscardHandler)) // a reader leaving is normal
	run := ""
	for e := range es {
		if started, ok := e.(*events.RunStartedEvent); ok {
			run = started.RunID()
		}
		err := out.WriteEvent(r.Context(), w, e)
		if err == nil {
			continue
		}
		if r.Context().Err() != nil { // the reader left
			return ""
		}
		if run != "" { // a run's end is its last event, so none was sent yet
			failed := events.NewRunErrorEvent(fmt.Sprintf("Part of the answer could not be sent to this page, so the run was stopped (%s: %v).", e.Type(), err),
				events.WithRunID(run), events.WithErrorCode("ENCODING_ERROR"))
			if out.WriteEvent(r.Context(), w, failed) != nil { // not the event but the connection: the reader left
				return ""
			}
		}
		slog.Error("harness-ui: an event could not be sent; the stream ends", "path", r.URL.Path, "event", e.Type(), "err", err)
		return run
	}
	return ""
}

func reply(w http.ResponseWriter, v any) error {
	w.Header().Set("Content-Type", "application/json")
	return json.NewEncoder(w).Encode(v)
}
