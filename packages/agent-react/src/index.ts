// Logic for the reusable agent UI: connects assistant-ui to our backend over AG-UI.
// The whole backend contract is one base URL, assistant-ui's durable-threads routes:
//   POST {url}/threads {tools, system, configOptions} new thread with the page's tools and instructions,
//                                         starting with the config options' values: {id} (the server assigns it)
//   POST {url}/threads/{id} {tools, system} { id, messages, running, runId, state } (a first read loads
//                                         the thread's session, with the tools and instructions)
//   POST {url}/threads/{id}/runs          start a run (AG-UI RunAgentInput → SSE)
//   GET  {url}/capabilities               what the agent declares about itself (AG-UI AgentCapabilities)
//   GET  {url}/options                    the config options a new thread would start with: {configOptions}
//   GET  {url}/threads                    list threads, newest first
//   POST {url}/threads/{id}/state {tools, system} the thread's state now, then each change (SSE)
//   GET  {url}/threads/{id}/stream        replay the latest run, then follow it live
//   POST {url}/threads/{id}/cancel?run=   cancel the run (partial answer kept)
//   POST {url}/threads/{id}/steer         {messages: [user message]} into the running turn: {steered}
//   POST {url}/threads/{id}/fork          a new thread with a copy of the conversation: {id}
// and signing the agent in when it refuses (401 with ACP's -32000, RUN_ERROR code auth_required),
// which @harness-ui/ui's SignIn uses: GET {url}/auth, POST {url}/auth, /auth/elicitations/{id},
// /auth/terminal, /auth/terminal/{id}/input (server/auth.go).
// Wiring follows assistant-ui's examples/with-pydantic-ai-durable (MyRuntimeProvider).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  type AssistantRuntime,
  type Toolkit,
  type AttachmentAdapter,
  CompositeAttachmentAdapter,
  type DictationAdapter,
  type PendingAttachment,
  type SpeechSynthesisAdapter,
  type FeedbackAdapter,
  SimpleImageAttachmentAdapter,
  SimpleTextAttachmentAdapter,
  type ThreadHistoryAdapter,
  type ThreadSuggestion,
} from "@assistant-ui/react";
import { type UseAgUiRuntimeOptions, useAgUiRuntime, useAgUiSetState, useAgUiState } from "@assistant-ui/react-ag-ui";
import { toToolsJSONSchema } from "assistant-stream";
import { runHttpRequest, transformHttpEventStream, type AgentCapabilities } from "@ag-ui/client";
import jsonPatch from "fast-json-patch"; // CommonJS: no named exports under Node
import type { StateDeltaEvent, StateSnapshotEvent } from "@ag-ui/core";
import type {
  AvailableCommand,
  CompactionStatus,
  ContentBlock,
  Cost,
  Notice,
  PermissionOption,
  PlanUpdateContent,
  PromptSuggestion,
  SessionConfigOption,
  ToolCallContent,
} from "@agentclientprotocol/sdk/unstable";
import { DurableHttpAgent, refusedUntilSignedIn, toRepository, toThreadMessages, type DurableThread, type DurableThreadSummary, type Opening } from "./durable-agent";

// Our backend also returns the session's AG-UI state with a thread, so the status
// widgets (model, mode, usage) show on load instead of after the next run.
// react-ag-ui's status error for a reply whose stream ended without RUN_FINISHED
// (AgUiThreadController.ts), which useDurableTakeover matches (cloud-durable.ts CONNECTION_ENDED).
const CONNECTION_ENDED = "The connection ended before the answer finished.";
const LOOKUP_RETRY_MS = 5_000; // cloud-durable.ts's

const stateOf = (thread: DurableThread | null) =>
  thread && "state" in thread ? { state: thread.state as never } : {};

export type AgentOptions = {
  url: string;
  /** Thread to open (optional; a new one otherwise, which its first message creates). */
  threadId?: string;
  /** Called when the user switches or starts a thread, e.g. to keep it in the URL ("": a new one,
   *  not created yet). */
  onThreadChange?: (threadId: string) => void;
  /** Initial AG-UI state sent with runs (optional). */
  state?: Record<string, unknown>;
  /** The fetch every request to the backend goes through: the host's auth, credentials, proxy...
   *  (the library has none). The global one by default. */
  fetch?: typeof fetch;
  /** Called when the backend can't be reached; the error is also returned. */
  onError?: (error: Error) => void;
  /** How the user's attachments are sent; inline by default: images, text files, and any other file
   *  (a PDF...: the agent gets it as a file, if it takes embedded resources). A host that uploads
   *  files first passes its own (the message then carries the file's URL). */
  attachments?: AttachmentAdapter;
  /** Where the user's thumbs up and down on an answer go; no thumbs without one. */
  feedback?: FeedbackAdapter;
  /** The app's tools, as an assistant-ui toolkit (AgentProvider registers it): a thread's session
   *  starts or loads with them. */
  toolkit?: Toolkit;
  /** The app's instructions to the agent (e.g. generative UI's), known from the start: a thread's
   *  session starts or loads with them as its system prompt, so they are not resent with every
   *  message (an agent without one gets them with each message, as model context). The thread
   *  opens once they are ready. */
  instructions?: string | Promise<string>;
  /** Speech to text into the message box (a microphone in the composer); no microphone without one. */
  dictation?: DictationAdapter;
  /** Reads an answer aloud (text to speech); none without one. */
  speech?: SpeechSynthesisAdapter;
  /** Context entries for each run (AG-UI `context`), read as each run starts, e.g. what page the
   *  user is on: react-ag-ui's `getRunContext`. The agent gets them with that run's message. */
  getRunContext?: UseAgUiRuntimeOptions["getRunContext"];
};

type Fetch = (url: string, init: RequestInit) => Promise<Response>; // the agent's

// Any file assistant-ui's own adapters don't take (a PDF, a document...), inline as a file part:
// the bridge sends it as an ACP embedded resource. assistant-ui has none for any file.
class InlineFileAttachmentAdapter implements AttachmentAdapter {
  accept = "*";
  async add({ file }: { file: File }) {
    return {
      id: crypto.randomUUID(),
      type: "document" as const,
      name: file.name,
      contentType: file.type,
      file,
      status: { type: "requires-action" as const, reason: "composer-send" as const },
    };
  }
  async send(attachment: PendingAttachment) {
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(attachment.file);
    });
    const mimeType = attachment.contentType || "application/octet-stream";
    return {
      ...attachment,
      status: { type: "complete" as const },
      content: [{ type: "file" as const, data: url.slice(url.indexOf(",") + 1), mimeType, filename: attachment.name }],
    };
  }
  async remove() {}
}

// The app's tools as a run sends them (react-ag-ui's toAgUiTools, not exported): the toolkit's,
// known from the first render, and any registered otherwise (useAssistantTool) by then. A thread's
// session gets them when it starts or loads: an agent takes a session's tools as it opens; a tool
// registered later reaches it in its own time (MCP tools/list_changed).
const toolsOf = (toolkit: Toolkit | undefined, runtime: AssistantRuntime | undefined) => {
  const defined = Object.fromEntries(Object.entries(toolkit ?? {}).filter(([, t]) => t.type !== "mcp")); // an MCP tool is not the app's
  const tools = { ...runtime?.thread.getModelContext().tools, ...defined };
  return Object.entries(toToolsJSONSchema(tools)).map(([name, t]) => ({
    name,
    description: t.description ?? "",
    parameters: t.parameters,
  }));
};

// A backend request that throws on an HTTP error.
const requester = (f: Fetch) => async (path: string, method: string, body?: unknown) => {
  const response = await f(path, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw Object.assign(new Error(`${method} ${path} failed: ${response.status}`), { authRequired: await refusedUntilSignedIn(response) });
  return response;
};

export function useAgentRuntime(options: AgentOptions) {
  const { url, threadId: initialThreadId, onThreadChange, state, onError } = options;
  // The host's callbacks and tools, current, without changing what depends on them (a failing start would
  // otherwise retry whenever the host re-renders with a new inline callback).
  const host = useRef({ onError, onThreadChange, toolkit: options.toolkit, instructions: options.instructions, getRunContext: options.getRunContext });
  useEffect(() => {
    host.current = { onError, onThreadChange, toolkit: options.toolkit, instructions: options.instructions, getRunContext: options.getRunContext };
  });
  // One agent for the whole session: switching threads changes its threadId,
  // so the runtime rejoins the new thread's run through the same agent.
  const runtimeRef = useRef<AssistantRuntime>(undefined); // the page's tools are read from it
  const creates = useRef<(state: unknown) => Promise<string>>(async () => ""); // create's, below
  // The agent wants signing in (a 401, or RUN_ERROR code auth_required: ACP auth_required), until signedIn.
  const [authRequired, setAuthRequired] = useState(false);
  const [agent] = useState(() => {
    const a = new DurableHttpAgent({ baseUrl: url, threadId: initialThreadId ?? "", initialState: state ?? {} });
    a.setFetch(options.fetch); // already for the first requests, which children's effects make
    a.opening = async () => {
      const system = (await host.current.instructions) ?? ""; // first: a tool registered meanwhile is in the list
      return { tools: toolsOf(host.current.toolkit, runtimeRef.current), system };
    };
    a.create = (state) => creates.current(state);
    a.authRequired = () => setAuthRequired(true);
    return a;
  });
  // Every backend request goes through the agent's fetch, which calls the host's current one.
  useEffect(() => {
    agent.setFetch(options.fetch);
  }, [agent, options.fetch]);
  const call = useMemo(() => requester(agent.fetch), [agent]);
  const [error, setError] = useState<Error>();
  const [reconnecting, setReconnecting] = useState(false); // the state stream dropped and is reconnecting
  const failed = useCallback((e: unknown) => {
    const err = e instanceof Error ? e : new Error(String(e));
    setError(err);
    if ((err as { authRequired?: boolean }).authRequired) setAuthRequired(true);
    host.current.onError?.(err);
  }, []);
  // What the agent declares about itself (AG-UI capabilities), so the UI offers what it supports
  // (Fork). Undefined until known, or when there is no declaration: AG-UI's "proceeds as it would
  // for an agent that declared nothing".
  const [capabilities, setCapabilities] = useState<AgentCapabilities>();
  useEffect(() => {
    let current = true;
    agent.getCapabilities().then(
      (c) => current && setCapabilities(c),
      () => {},
    );
    return () => {
      current = false;
    };
  }, [agent]);
  const [threadId, setThreadId] = useState(agent.threadId);
  // Which thread is open, as the page sees it: another thread opened (from the list, a new one, one not found) is
  // another key; a new thread saved by its first message keeps its key, its id going from "" to the server's.
  const [threadKey, setThreadKey] = useState(0);
  const keyRef = useRef(0); // the key now, read by a save that ends later
  // The key as it is this moment, before React draws it: what a send already on its way checks.
  const threadKeyNow = useCallback(() => keyRef.current, []);
  const [threads, setThreads] = useState<DurableThreadSummary[]>([]);
  // The agent's prompt suggestions (ACP) as assistant-ui's follow-up suggestions.
  const [suggestions, setSuggestions] = useState<ThreadSuggestion[]>([]);
  const attachments = useMemo(
    () =>
      options.attachments ??
      new CompositeAttachmentAdapter([
        new SimpleImageAttachmentAdapter(),
        new SimpleTextAttachmentAdapter(),
        new InlineFileAttachmentAdapter(), // last: any other file
      ]),
    [options.attachments],
  );

  // Only the latest list request may update the list.
  const listRequest = useRef(0);
  const refreshThreads = useCallback(() => {
    const request = ++listRequest.current;
    agent.listThreads().then(
      (list) => {
        if (request === listRequest.current) setThreads(list);
      },
      () => {},
    );
  }, [agent]);
  useEffect(refreshThreads, [refreshThreads]);
  const select = useCallback(
    (id: string, saved = false, fresh = false) => {
      // Another thread is another key; the open thread opened again (a list load answered twice) is not; a new thread
      // is always another, even from a new thread (both "").
      const another = !saved && (fresh || id !== agent.threadId);
      agent.open(id);
      setThreadId(id);
      if (another) setThreadKey(++keyRef.current);
      setSuggestions([]); // the last thread's
      host.current.onThreadChange?.(id);
    },
    [agent],
  );
  // A new thread is only on the page until its first message, whose run creates it (the agent's
  // runAgent): the server assigns thread ids (an agent session's id), and starts its session with the
  // page's tools and instructions; the thread's state follows on its state stream (useThreadState).
  // A failed create fails that run (shown, the message kept), and the next message tries again.
  // Its session starts with the config options the new thread showed (GET /options), as set.
  const create = useCallback(async (state: unknown) => {
    const configOptions = (state as AgentState | undefined)?.configOptions;
    const opened = keyRef.current;
    const response = await call(`${url}/threads`, "POST", { ...(await agent.opening()), ...(configOptions && { configOptions }) });
    const id = ((await response.json()) as { id: string }).id;
    setError(undefined);
    // The same thread, now saved, unless another was opened while it was being saved: then opening it is a switch.
    select(id, keyRef.current === opened);
    refreshThreads(); // the list shows it now, not at the run's end
    return id;
  }, [url, select, call, agent, refreshThreads]);
  useEffect(() => {
    creates.current = create;
  });
  const newThread = useCallback(() => {
    setError(undefined);
    select("", false, true);
  }, [select]);
  // A thread the server doesn't have (404: deleted, or not the user's) is said, and a new one opens.
  const notFound = useCallback(() => {
    select("");
    failed(new Error("Thread not found"));
    return { messages: [] };
  }, [failed, select]);
  // A running thread's run, rejoined once the thread has loaded (the effect after useAgUiRuntime).
  const rejoin = useRef<{ threadId: string; parentId: string | null }>(undefined);
  // The thread as the server keeps it (the server stores every message: append has nothing to do),
  // plus the thread's state. A running thread isn't returned with unstable_resume: react-ag-ui
  // 0.1.11 would rejoin inside the load (src/runtime/AgUiThreadController.ts:653-669, startRun
  // before loadFinished; unchanged on assistant-ui main), and core 0.3.37 runs no tool seen while
  // loading (src/runtimes/tool-invocations/ToolInvocationTracker.ts:316-322: "tool calls are
  // recorded ... but `streamCall` / `execute` do not fire"), so a page tool call the run waits on
  // would never run (test/replay.test.mjs, "rejoined mid-turn").
  const history = useMemo<ThreadHistoryAdapter>(
    () => ({
      async load() {
        if (!agent.threadId) return { messages: [] }; // a new thread
        const thread = await agent.getThread();
        if (!thread) return notFound();
        const repository = toRepository(thread);
        if (thread.running) rejoin.current = { threadId: agent.threadId, parentId: repository.headId ?? null };
        return { ...repository, ...stateOf(thread) };
      },
      async append() {},
    }),
    [agent, notFound],
  );
  const threadList = useMemo(
    () => ({
      threadId,
      threads: threads.map(({ id, title }) => ({ status: "regular" as const, id, title })),
      onSwitchToNewThread: newThread,
      // Rename and delete act on the harness's session; the list then reloads from it.
      // A failure is shown (onError). Rename rethrows so the rename box stays open; assistant-ui
      // doesn't catch a delete's rejection, and keeps the item either way.
      onRename: async (id: string, title: string) => {
        await call(`${url}/threads/${encodeURIComponent(id)}/title`, "POST", { title }).catch((e) => {
          failed(e);
          throw e;
        });
        refreshThreads();
      },
      onDelete: async (id: string) => {
        // The open thread: a new one first, as assistant-ui's own thread list does
        // (_ensureThreadIsNotMain); not deleted if that fails (shown).
        if (id === agent.threadId) await runtimeRef.current?.threads.switchToNewThread();
        if (id === agent.threadId) return;
        await call(`${url}/threads/${encodeURIComponent(id)}`, "DELETE").then(refreshThreads, failed);
      },
      onSwitchToThread: async (id: string) => {
        // Load first, so a failed load leaves the current thread selected.
        const thread = await agent.getThread(id);
        if (!thread) return notFound();
        select(id);
        return { messages: toThreadMessages(thread), unstable_resume: thread.running, ...stateOf(thread) };
      },
    }),
    [agent, call, failed, newThread, notFound, refreshThreads, select, threadId, threads, url],
  );

  // Messages sent during a run queue up and go when it ends (ACP: a follow-up is the next prompt);
  // `steer` sends one into the running turn instead.
  const runtime = useAgUiRuntime({
    agent,
    suggestions,
    adapters: { history, threadList, attachments, feedback: options.feedback, dictation: options.dictation, speech: options.speech },
    unstable_enableMessageQueue: true,
    // A run that fails is the thread's error callout (the banner, `error`), as Zed shows a failed turn
    // (thread_view.rs:14506, render_thread_error@2664a0a); its message shows no second copy (thread.aui.tsx MessageError).
    onError: failed,
    getRunContext: (input) => host.current.getRunContext?.(input) ?? [], // the latest, at each run
  });
  // A layout effect: it runs before every passive effect, a child's too (a thread's first read).
  useLayoutEffect(() => {
    runtimeRef.current = runtime;
  }, [runtime]);
  // Once loaded, a running thread rejoins its run with resumeRun, as assistant-ui's
  // useDurableTakeover does (examples/with-pydantic-ai-durable/lib/cloud-durable.ts:
  // thread.resumeRun({ parentId: repository.headId })); react-ag-ui follows it through connect()
  // (CHANGELOG 0.1.10, #10559), and outside the load its page tool calls run as live.
  // A reply whose stream broke off (react-ag-ui: "The connection ended before the answer
  // finished.") reads the thread again, which rejoins it if it is still running, or shows its
  // answer, as useDurableTakeover does (cloud-durable.ts: tailStateOf "stale", then
  // thread.import and resumeRun; at most once per reply; a failed read tried again after 5 s).
  useEffect(() => {
    const thread = runtime.thread;
    let disposed = false;
    let busy = false;
    let checkedId: string | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      if (disposed) return;
      const { isRunning, isLoading, messages } = thread.getState();
      const pending = rejoin.current;
      if (pending && !isLoading) {
        rejoin.current = undefined;
        if (pending.threadId === agent.threadId) thread.resumeRun({ parentId: pending.parentId });
        return;
      }
      const last = messages.at(-1);
      if (busy || isRunning || isLoading || last?.role !== "assistant" || last.id === checkedId) return;
      if (last.status?.type !== "incomplete" || last.status.reason !== "error" || last.status.error !== CONNECTION_ENDED) return;
      checkedId = last.id;
      busy = true;
      void (async () => {
        const id = agent.threadId; // a switch while reading: the read was another thread's
        try {
          const repository = await history.load();
          if (disposed || agent.threadId !== id || thread.getState().isRunning) return;
          thread.import(repository);
        } catch (error) {
          console.warn("[durable] could not take the run over", error); // cloud-durable.ts's
          retry = setTimeout(() => {
            checkedId = undefined; // only now: until then the reply stays checked, so nothing reads it again
            check();
          }, LOOKUP_RETRY_MS);
        } finally {
          busy = false;
        }
        check(); // the rejoin load scheduled
      })();
    };
    check();
    const unsubscribe = thread.subscribe(check);
    return () => {
      disposed = true;
      clearTimeout(retry);
      unsubscribe();
    };
  }, [runtime, agent, history]);
  // Sends text into the thread's running turn (ACP steering); false when no turn took it.
  const steer = useCallback(
    async (text: string) => {
      try {
        const response = await call(`${url}/threads/${encodeURIComponent(agent.threadId)}/steer`, "POST", {
          messages: [{ id: crypto.randomUUID(), role: "user", content: text }],
        });
        return ((await response.json()) as { steered: boolean }).steered;
      } catch (e) {
        failed(e);
        return false;
      }
    },
    [agent, call, failed, url],
  );


  // Starts a thread with a copy of thread id's conversation (ACP session/fork) and opens it.
  const fork = useCallback(
    async (id: string) => {
      try {
        const response = await call(`${url}/threads/${encodeURIComponent(id)}/fork`, "POST");
        const forked = ((await response.json()) as { id: string }).id;
        refreshThreads();
        await runtime.threads.switchToThread(forked);
      } catch (e) {
        failed(e);
      }
    },
    [call, failed, refreshThreads, runtime, url],
  );

  // Refresh the list when a run starts or ends (titles, running state).
  useEffect(() => {
    let wasRunning = runtime.thread.getState().isRunning;
    return runtime.thread.subscribe(() => {
      const { isRunning } = runtime.thread.getState();
      if (isRunning !== wasRunning) refreshThreads();
      wasRunning = isRunning;
    });
  }, [runtime, refreshThreads]);

  return { authRequired, signedIn: () => (setAuthRequired(false), setError(undefined), refreshThreads()), runtime, agent, threadId, threadKey, threadKeyNow, onSuggestions: setSuggestions, onError: failed, error, dismissError: () => setError(undefined), reconnecting, onReconnecting: setReconnecting, steer, fork, capabilities, fetch: agent.fetch, opening: agent.opening };
}

// AG-UI interrupts other than approvals (e.g. elicitation). Experimental in
// react-ag-ui, so the UI imports them from here: one place to adapt.
export {
  useAgUiInterrupts as useInterrupts,
  useAgUiSubmitInterruptResponses as useSubmitInterruptResponses,
  fromAgUiMessages, // a subagent's messages as thread messages (ui subagents.tsx)
} from "@assistant-ui/react-ag-ui";

// AG-UI shared state as the backend sends it: the session's ACP data, typed by ACP's own SDK
// (the bridge sends ACP's values as they are), plus the context usage and title it keeps.
export type AgentState = {
  sessionId?: string; // the ACP session: sent back with every run, it continues that session
  configOptions?: SessionConfigOption[]; // model, effort, mode...
  usage?: { used: number; size: number; cost?: Cost | null } | null;
  plans?: Record<string, PlanUpdateContent>; // by plan id
  sessionInfo?: { title?: string; updatedAt?: string } | null;
  commands?: AvailableCommand[]; // the agent's slash commands
  suggestions?: PromptSuggestion[]; // likely next prompts
};

export type { AvailableCommand, CompactionStatus, ContentBlock, Notice, PermissionOption, PlanUpdateContent, PromptSuggestion, SessionConfigOption, ToolCallContent };

type StateEvent = StateSnapshotEvent | StateDeltaEvent;

/** Follows the thread's state on its state stream (POST {url}/threads/{id}/state), which the server
 *  sends between runs too: the harness changes it then as well (its commands once the session
 *  starts, suggestions after a turn). Patches by key, so the harness wins for what it changed.
 *  Mount inside the runtime provider; `onSuggestions`, `onError` and `onReconnecting` are useAgentRuntime's. */
export function useThreadState(
  url: string,
  threadId: string,
  f: Fetch, // useAgentRuntime's: the host's fetch
  onSuggestions: (s: ThreadSuggestion[]) => void,
  onError: (e: Error) => void, // a refused stream, or an event it can't read
  onReconnecting: (reconnecting: boolean) => void,
  opening?: () => Promise<Opening>, // the page's tools and instructions: the stream may be what first loads the thread's session
) {
  const setState = useAgUiSetState<AgentState>();
  const apply = useRef({ setState, onSuggestions, onError, onReconnecting });
  useEffect(() => {
    apply.current = { setState, onSuggestions, onError, onReconnecting };
  });
  useEffect(() => {
    if (!threadId) {
      // A new thread, which its first message makes: the config options it would start with
      // (GET /options: ACP session/options), shown and set before then. None when the agent can't
      // say (501); then the thread starts with the agent's own.
      const abort = new AbortController();
      void (async () => {
        const r = await f(`${url}/options`, { signal: abort.signal });
        if (r.status === 501) return;
        if (!r.ok) throw new Error(`GET options failed: ${r.status}`);
        const { configOptions } = (await r.json()) as { configOptions?: SessionConfigOption[] };
        if (configOptions?.length) apply.current.setState(() => ({ configOptions }));
      })().catch((e: unknown) => abort.signal.aborted || apply.current.onError(e instanceof Error ? e : new Error(String(e))));
      return () => abort.abort();
    }
    const abort = new AbortController();
    // What the server last sent, per key (config options: per option), across the stream's
    // reconnects: only what the harness changed since is applied, so a reconnect's snapshot, or the
    // harness changing another option, keeps a picker edit the user has not sent yet.
    const sent: Record<string, string> = {};
    const changed = (key: string, value: unknown) => {
      const json = JSON.stringify(value);
      if (sent[key] === json) return false;
      sent[key] = json;
      return true;
    };
    let server: Record<string, unknown> = {}; // the server's state, as its snapshots and deltas (JSON Patch) make it
    const onEvent = (e: StateEvent) => {
      server = e.type === "STATE_SNAPSHOT" ? jsonPatch.deepClone(e.snapshot ?? {}) : jsonPatch.applyPatch(jsonPatch.deepClone(server), e.delta).newDocument;
      const values: Record<string, unknown> = { ...server };
      // a key the server's state lacks went away (while reconnecting, say)
      for (const key of Object.keys(sent)) if (!key.includes("/") && !(key in values)) values[key] = undefined;
      // Decided here, not in the updater, which React may run twice.
      const keys = Object.keys(values).filter((key) => key !== "configOptions" && changed(key, values[key]));
      const options = values.configOptions as SessionConfigOption[] | undefined;
      const fresh = new Set(options?.filter((o) => changed(`configOptions/${o.id}`, o)).map((o) => o.id));
      apply.current.setState((prev) => {
        const next: Record<string, unknown> = { ...prev };
        for (const key of keys) {
          if (values[key] === undefined) delete next[key];
          else next[key] = values[key];
        }
        if (options && (e.type === "STATE_SNAPSHOT" || fresh.size))
          next.configOptions = options.map((o) =>
            fresh.has(o.id) ? o : (prev?.configOptions?.find((m) => m.id === o.id) ?? o),
          );
        return next as AgentState;
      });
      // A snapshot always sets them: a thread without suggestions clears the last thread's.
      if (e.type === "STATE_SNAPSHOT" || keys.includes("suggestions"))
        apply.current.onSuggestions(toSuggestions({ suggestions: values.suggestions as PromptSuggestion[] | undefined }));
    };
    void (async () =>
      follow(
        f,
        `${url}/threads/${encodeURIComponent(threadId)}/state`,
        abort.signal,
        onEvent,
        (e) => apply.current.onError(e),
        (r) => apply.current.onReconnecting(r),
        JSON.stringify((await opening?.()) ?? {}),
      ))().catch((e: unknown) => apply.current.onError(e instanceof Error ? e : new Error(String(e)))); // the instructions failed
    return () => abort.abort();
  }, [url, threadId, f, opening]);
}

// follow reads an SSE stream through the host's fetch (an EventSource cannot use it), and
// reconnects after a drop, as an EventSource would: a lost connection, or a server error (a
// restarting backend behind a proxy answers 502); a refused stream (a 4xx) ends it.
// onReconnecting hears when a drop starts reconnecting (true) and when a stream is back or ended (false).
async function follow<T>(
  f: Fetch,
  url: string,
  signal: AbortSignal,
  onEvent: (e: T) => void,
  onError: (e: Error) => void,
  onReconnecting: (reconnecting: boolean) => void,
  body: string,
) {
  const retry = 3000; // ms before reconnecting: EventSource's usual default
  while (!signal.aborted) {
    try {
      const response = await f(url, {
        method: "POST",
        headers: { accept: "text/event-stream", "content-type": "application/json" },
        body,
        signal,
      });
      if (response.status >= 500) throw new Error(`POST ${url}: ${response.status}`); // a drop: retry
      onReconnecting(false);
      if (response.status === 404) return; // no such thread: the history load says so
      if (!response.ok || !response.body) return onError(new Error(`POST ${url} failed: ${response.status}`));
      // Read as AG-UI's client reads a run's stream (@ag-ui/client: runHttpRequest, parseSSEStream).
      await new Promise<void>((resolve, reject) => {
        const stop = () => (sub.unsubscribe(), resolve());
        const sub = transformHttpEventStream(runHttpRequest(() => Promise.resolve(response))).subscribe({
          next: (e) => {
            try {
              onEvent(e as T);
            } catch (err) {
              onError(err instanceof Error ? err : new Error(String(err))); // this event only: the stream goes on
            }
          },
          error: reject,
          complete: resolve,
        });
        signal.addEventListener("abort", stop, { once: true });
        sub.add(() => signal.removeEventListener("abort", stop));
      });
    } catch (e) {
      if (signal.aborted) return;
      // A stream it can't read (not a dropped connection, a TypeError): said, then reconnected.
      if (!(e instanceof TypeError)) onError(e instanceof Error ? e : new Error(String(e)));
    }
    onReconnecting(true);
    await new Promise((resolve) => setTimeout(resolve, retry));
  }
}

// A suggestion's prompt is ACP content; the text blocks are what the user would send.
const toSuggestions = (state: AgentState): ThreadSuggestion[] =>
  (state.suggestions ?? [])
    .map((s) => ({ prompt: s.prompt.map((b) => (b.type === "text" ? b.text : "")).join("") }))
    .filter((s) => s.prompt !== "");

export const useAgentState = () => useAgUiState<AgentState>();

/** Change a config option (a select: model, effort, mode...; or an on/off one). Applied on the next run:
 *  the list goes back to the backend with `currentValue` edited in place. */
export function useSetConfigOption() {
  const setState = useAgUiSetState<AgentState>();
  // A select's value id, or a boolean option's value.
  return (configId: string, value: string | boolean) =>
    setState((prev) => ({
      ...prev,
      configOptions: (prev?.configOptions ?? []).map((o) =>
        o.id === configId && (o.type === "select" ? typeof value === "string" : typeof value === "boolean")
          ? ({ ...o, currentValue: value } as SessionConfigOption)
          : o,
      ),
    }));
}
