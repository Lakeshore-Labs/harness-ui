// Copied from assistant-ui examples/with-pydantic-ai-durable/lib/durable-agent.ts (their
// durable-threads docs say to copy it; it is not published as a package). Changes: runs go to
// the thread's own route (POST /threads/{id}/runs), whose runs outlive the request; a plain AG-UI
// endpoint (server.AGUI) stops a run its client leaves. And getCapabilities() reads the server's (GET
// /capabilities), as AG-UI's ADK integration does. And a new thread is created on the server at its
// first run (the server assigns its id), as assistant-ui's thread lists create one at its first message.
import {
  HttpAgent,
  type AgentCapabilities,
  runHttpRequest,
  transformHttpEventStream,
  type AgentSubscriber,
  type HttpAgentConfig,
  type RunAgentInput,
  type RunAgentParameters,
} from "@ag-ui/client";
import {
  ExportedMessageRepository,
  type ThreadMessage,
} from "@assistant-ui/react";
import { fromAgUiMessages } from "@assistant-ui/react-ag-ui";
import { AgentCapabilitiesSchema } from "@ag-ui/core/schemas";
import { catchError, EMPTY, finalize, from, switchMap, tap, throwError } from "rxjs";

export type DurableThread = {
  id: string;
  messages: unknown[];
  running: boolean;
  state?: { waitingForAppTools?: Record<string, string> };
  /** The thread's latest run. */
  runId: string | null;
};

// Loading history is enough when the previous page already received the outstanding tool call.
export const shouldRejoin = (thread: DurableThread) =>
  thread.running && !Object.keys(thread.state?.waitingForAppTools ?? {}).length;

export type DurableThreadSummary = {
  id: string;
  title?: string;
  running: boolean;
  updatedAt: number;
};

type DurableHttpAgentConfig = Omit<HttpAgentConfig, "url"> & {
  /** Base URL of the server, e.g. `http://localhost:8000`. */
  baseUrl: string;
};

/** What a thread's session opens with ({tools, system}, POST /threads and a thread's first read):
 *  the page's tools and instructions. */
export type Opening = { tools: RunAgentInput["tools"]; system: string };

/**
 * An AG-UI HTTP agent for a server whose runs outlive the request.
 *
 * `connect()` rejoins the thread's run in flight, which the runtime calls when
 * a restored thread is still running. `abortRun()` cancels the run on the
 * server, so Stop stops it. Leaving the thread only drops the connection.
 */
export class DurableHttpAgent extends HttpAgent {
  readonly baseUrl: string;
  private runId: string | undefined;
  private resultUpload?: { thread: string; controller: AbortController; timer?: ReturnType<typeof setTimeout> };
  /** A queued message may interrupt an upload only if the server has not acknowledged it in time. */
  waitForResultUpload(thread: string) {
    const upload = this.resultUpload;
    if (!upload || upload.thread !== thread || upload.timer !== undefined) return;
    upload.timer = setTimeout(() => {
      delete upload.timer;
      if (this.resultUpload === upload && this.threadId === thread && this.hasQueuedMessage()) upload.controller.abort();
    }, 10_000);
  }
  hasQueuedMessage: () => boolean = () => false;
  // The run a restored thread reported as running, which connectAgent() rejoins.
  private runningRunIds = new Map<string, string>();
  /** The thread's AG-UI messages as it was last read (getThread), with what react-ag-ui's history leaves out of its
   *  thread: a subagent's messages and activities (subagentRunId), which a subagent's card reads. */
  history: { threadId: string; messages: unknown[] } | null = null;
  private historyListeners = new Set<() => void>();
  subscribeHistory(listener: () => void) {
    this.historyListeners.add(listener);
    return () => void this.historyListeners.delete(listener);
  }

  /** The page's tools (AG-UI tools) and instructions, sent when the thread is read: its first read
   *  loads its session with them, as an agent takes a session's tools and system prompt when it opens. */
  opening: () => Promise<Opening> = async () => ({ tools: [], system: "" });

  /** Creates the new thread on the server at its first run (POST /threads), from the run's state
   *  (its config options, as the page showed and the user set them): its id. */
  create: (state: unknown) => Promise<string> = () => Promise.reject(new Error("no thread"));

  /** Called when a run fails with RUN_ERROR code auth_required (ACP auth_required): the agent wants
   *  signing in. react-ag-ui keeps only the error's message, so it is read off the stream here. */
  authRequired: () => void = () => {};

  // The open thread, "" for a new one the server hasn't created yet (react-ag-ui runs it as "main").
  private opened: string;

  // The host's fetch, which every request goes through (the host's auth, credentials, proxy...),
  // read when each request is made, so a fetch the host replaced applies at once.
  private hostFetch?: typeof fetch;

  constructor({ baseUrl, ...config }: DurableHttpAgentConfig) {
    super({ ...config, url: baseUrl }); // each run goes to its thread's route (run)
    this.baseUrl = baseUrl;
    this.fetch = (input, init) => (this.hostFetch ?? globalThis.fetch)(input, init);
    this.opened = this.threadId;
  }

  /** Sets the host's fetch for the requests from now on (the global one if none). */
  setFetch(f: typeof fetch | undefined) {
    this.hostFetch = f;
  }

  /** Switches the agent to another thread: its runs, rejoins and cancels now target it; "" is a new
   *  one, which its first run creates. The last thread's pending interrupts stay with it: AG-UI's
   *  agent refuses a run that leaves them unanswered (onInitialize), and a paused thread reopened
   *  gets them again from the run it rejoins. */
  open(threadId: string) {
    if (threadId !== this.threadId) this.pendingInterrupts = [];
    this.threadId = this.opened = threadId;
  }

  override async runAgent(parameters?: RunAgentParameters, subscriber?: AgentSubscriber) {
    if (!this.opened) this.open(await this.create(this.state)); // react-ag-ui sets the run's state first
    return super.runAgent(parameters, subscriber);
  }

  private threadUrl(path = "") {
    return `${this.baseUrl}/threads/${encodeURIComponent(this.threadId)}${path}`;
  }

  // A run's stream that breaks once the run has started ends as one that ended early: the run goes
  // on on the server (leaving only detaches), so react-ag-ui marks the reply "The connection ended
  // before the answer finished.", which the page rejoins as useDurableTakeover does (index.ts).
  // A failure before the first event (the server refused the run) fails it, as before.
  override run(input: RunAgentInput) {
    this.runId = input.runId;
    this.url = `${this.baseUrl}/threads/${encodeURIComponent(input.threadId)}/runs`;
    let started = false;
    const last = input.messages.at(-1);
    const pending = (input.state as DurableThread["state"])?.waitingForAppTools;
    const upload: typeof this.resultUpload = last?.role === "tool" && pending?.[last.toolCallId]
      ? { thread: input.threadId, controller: this.abortController } : undefined;
    const clear = () => {
      clearTimeout(upload?.timer);
      if (this.resultUpload === upload) this.resultUpload = undefined;
    };
    this.resultUpload = upload;
    if (upload && this.hasQueuedMessage()) this.waitForResultUpload(input.threadId);
    return super.run(input).pipe(
      tap((event) => {
        started = true;
        clear(); // RUN_STARTED acknowledges delivery; the normal queue now owns the follow-up.
        if (event.type === "RUN_ERROR" && (event as { code?: string }).code === "auth_required") this.authRequired();
      }),
      catchError((error: unknown) => {
        if (started) return EMPTY;
        if (!upload || this.threadId !== input.threadId || this.runId !== input.runId || !this.hasQueuedMessage()) {
          return throwError(() => error);
        }
        // The server may have accepted the result before the response was lost. Rejoin
        // only that run. A result upload is never repeated.
        return from(this.getThread(input.threadId)).pipe(switchMap((thread) => {
          if (this.threadId === input.threadId && this.runId === input.runId &&
              thread?.runId === input.runId && shouldRejoin(thread)) {
            this.abortController = new AbortController();
            return this.connect(input);
          }
          return EMPTY;
        }));
      }),
      finalize(clear),
    );
  }

  override connectAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ) {
    this.runId = this.runningRunIds.get(this.threadId);
    this.abortController = new AbortController();
    return super.connectAgent(parameters, subscriber);
  }

  protected override connect(input: RunAgentInput) {
    return transformHttpEventStream(
      runHttpRequest(() =>
        this.fetch(
          `${this.baseUrl}/threads/${encodeURIComponent(input.threadId)}/stream`,
          {
            headers: { ...this.headers, Accept: "text/event-stream" },
            signal: this.abortController.signal,
          },
        ),
      ),
      this.debugLogger,
    );
  }

  override abortRun() {
    const query = this.runId ? `?run=${encodeURIComponent(this.runId)}` : "";
    void this.fetch(this.threadUrl(`/cancel${query}`), {
      method: "POST",
      headers: this.headers,
      keepalive: true,
    }).catch(() => {});
    super.abortRun();
  }

  override async detachActiveRun() {
    const detached = super.detachActiveRun();
    this.abortController.abort();
    await detached;
  }

  async getThread(threadId = this.threadId): Promise<DurableThread | null> {
    const response = await this.fetch(
      `${this.baseUrl}/threads/${encodeURIComponent(threadId)}`,
      {
        method: "POST",
        headers: { ...this.headers, "content-type": "application/json" },
        body: JSON.stringify(await this.opening()),
      },
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`POST thread failed: ${response.status}`);
    const thread = (await response.json()) as DurableThread;
    if (thread.running && thread.runId) {
      this.runningRunIds.set(threadId, thread.runId);
    } else {
      this.runningRunIds.delete(threadId);
    }
    this.history = { threadId, messages: thread.messages };
    for (const listener of this.historyListeners) listener();
    return thread;
  }

  /** What the agent declares about itself (AG-UI capabilities). It throws when there is no
   *  declaration it can validate: the caller then proceeds as for an agent that declared nothing. */
  override async getCapabilities(): Promise<AgentCapabilities> {
    const response = await this.fetch(`${this.baseUrl}/capabilities`, {
      headers: { ...this.headers, Accept: "application/json" },
    });
    if (!response.ok) throw new Error(`GET capabilities failed: ${response.status}`);
    return AgentCapabilitiesSchema.parse(await response.json());
  }

  async listThreads(): Promise<DurableThreadSummary[]> {
    const response = await this.fetch(`${this.baseUrl}/threads`, {
      headers: this.headers,
    });
    if (!response.ok) {
      if (await refusedUntilSignedIn(response)) this.authRequired(); // the sign-in shows before the first message
      throw new Error(`GET threads failed: ${response.status}`);
    }
    return (await response.json()) as DurableThreadSummary[];
  }
}

// An activity in a turn with no assistant message (a compaction in a turn that ended at max_tokens) in an assistant
// message of its own, after the turn's user message, where react-ag-ui's placeholder holds it live: its history
// converter (fromAgUiMessages) would put it in the previous turn's answer, above the user message. Placed by its
// position in the AG-UI messages, as the subagent card places a child's work.
const ownTurns = (messages: unknown[]) => {
  const placed: unknown[] = []
  let open = false // a user message with no assistant message after it yet
  for (const m of messages as { id?: string; role?: string; subagentRunId?: string }[]) {
    if (m.role === "user") open = true
    else if (m.role === "assistant") open = false
    else if (m.role === "activity" && open && !m.subagentRunId) {
      placed.push({ id: `${m.id}-turn`, role: "assistant", content: "" })
      open = false
    }
    placed.push(m)
  }
  return placed
}

export const toRepository = (thread: DurableThread | null) =>
  // Each AG-UI message as the message it was live: react-ag-ui streams one per message id, so
  // joining a turn's records here (joinAdjacentAssistantMessages) would give the answer other ids
  // than live, and a MESSAGES_SNAPSHOT would re-key it mid-session (test/replay.test.mjs).
  ExportedMessageRepository.fromArray(withAppServers(fromAgUiMessages(ownTurns(thread?.messages ?? [])), thread?.messages ?? []));

// A restored call's MCP app with its server, as live: react-ag-ui's history reads the app from the
// tool message (its resourceUri) and passes over the mcp-apps activity, which names the server
// (serverId) the app's view asks; live, that activity gives it. Without it a thread with several
// MCP servers can't tell whose app it is.
function withAppServers<M>(converted: M[], messages: unknown[]): M[] {
  const server = new Map<string, string>();
  for (const m of messages as { role?: string; activityType?: string; content?: { toolCallId?: unknown; serverId?: unknown } }[])
    if (m.role === "activity" && m.activityType === "mcp-apps" && typeof m.content?.toolCallId === "string" && typeof m.content.serverId === "string" && m.content.serverId)
      server.set(m.content.toolCallId, m.content.serverId);
  if (!server.size) return converted;
  type Part = { toolCallId?: string; mcp?: { app?: { serverId?: string } } };
  return converted.map((message) => {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) return message;
    return {
      ...message,
      content: content.map((p: Part) => {
        const id = p.toolCallId !== undefined ? server.get(p.toolCallId) : undefined;
        return id && p.mcp?.app && !p.mcp.app.serverId ? { ...p, mcp: { ...p.mcp, app: { ...p.mcp.app, serverId: id } } } : p;
      }),
    };
  });
}

export const toThreadMessages = (
  thread: DurableThread | null,
): ThreadMessage[] =>
  toRepository(thread).messages.map(({ message }) => message);

/** Whether a failed response is the agent's refusal until it is signed in: a 401 whose body is ACP's
 *  auth_required error (-32000), not the host's own 401. */
export async function refusedUntilSignedIn(response: Response) {
  if (response.status !== 401) return false;
  try {
    return ((await response.clone().json()) as { code?: number }).code === -32000;
  } catch {
    return false;
  }
}
