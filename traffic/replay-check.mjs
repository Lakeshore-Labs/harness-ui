// Replays the browser side of a recording (<scenario>/agui.jsonl: the browser's requests;
// a JSON response is checked against the row's `expect`)
// against a live bridge whose agent is replay-agent.mjs, then checks what came back:
//   1. every event is valid AG-UI 1.0 (@ag-ui/core schemas; no fields outside them)
//   2. it equals the reviewed golden file: conversation events in order, and the final state
// usage: node replay-check.mjs <scenario-dir> <bridge-base-url> <golden.jsonl>
import { readFileSync, writeFileSync } from "node:fs";
import { EventSchemas } from "@ag-ui/core/schemas";

const [dir, base, golden] = process.argv.slice(2);
const lines = readFileSync(`${dir}/agui.jsonl`, "utf8").split("\n").filter(Boolean);
const rows = lines.map((l) => JSON.parse(l));
// UPDATE_EXPECT=1: a row's explicit expect takes what the bridge answers now, as go test -update rewrites a golden
// (a change to the bridge's history shape; the recorded frames stay as recorded). Review the diff.
const updated = new Set();
// Stop: the browser left a stream after n frames (as recorded: the frames it had read).
const frames = (id) => rows.filter((r) => r.id === id && r.dir === "res").length;
const threadClient = rows.some((r) => r.path?.startsWith("/threads"));
const closed = new Map(rows.filter((r) => r.dir === "close" && r.by === "client").map((r) => [r.id, r.after ?? frames(r.id)]));

const problems = [];
function validate(e) {
  const r = EventSchemas.safeParse(e);
  if (!r.success) return problems.push(`invalid ${e.type}: ${r.error.issues.map((i) => i.path.join(".") + " " + i.message).join("; ")}`);
  // The schema passes unknown keys through (the client drops them), so check the event's own keys.
  const member = EventSchemas.options.find((o) => o.shape?.type?.value === e.type);
  const extra = member ? Object.keys(e).filter((k) => !(k in member.shape)) : [];
  if (extra.length) problems.push(`${e.type} has fields not in AG-UI 1.0: ${extra.join(", ")}`);
}

// An event as comparable JSON: no timestamp, keys sorted at every level.
const canonical = (v) =>
  Array.isArray(v) ? v.map(canonical)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).filter((k) => k !== "timestamp").sort().map((k) => [k, canonical(v[k])]))
      : v;
const live = [];
// Browser requests go out as recorded: each waits for the requests that had ended (their last
// frame) before it started, and goes out alongside the ones still open then (the page sends some
// at once, e.g. the thread list and a new thread; a steer goes into a run's open stream), once the
// previous one, if open, has delivered the events the browser had read by then (a steer follows
// what the user saw).
const endedAt = (id) => rows.findLast((r) => r.id === id && r.dir !== "req")?.t; // none: a curated row
const readBy = (id, t) => rows.filter((r) => r.id === id && r.dir === "res" && r.t <= t).length;
const received = new Map(); // request id -> events read so far
const progress = new Set(); // waiters, woken on every event
const reads = (id, n) =>
  new Promise((resolve) => {
    const check = () => (received.get(id) ?? 0) >= n && (progress.delete(check), resolve());
    progress.add(check);
    check();
  });
const reqs = rows.filter((r) => r.dir === "req");
const leaving = new Map(); // request id -> the browser leaving its stream
const isState = (o) => reqs.find((q) => q.id === o.id)?.path.endsWith("/state"); // a thread's state stream
let open = []; // requests sent and not waited for: { id, p }
for (const [k, q] of reqs.entries()) {
  const ended = open.filter((o) => !(endedAt(o.id) > q.t));
  open = open.filter((o) => endedAt(o.id) > q.t);
  for (const o of ended.filter(isState)) leaving.get(o.id)?.(); // a state stream the page left: it never ends on its own
  await Promise.all(ended.map((o) => o.p));
  const prev = open.find((o) => o.id === reqs[k - 1]?.id); // the request just before, still open
  // or it ended short; not a state stream, whose count is timing (below): nothing waits on it
  if (prev && !isState(prev)) await Promise.race([reads(prev.id, readBy(prev.id, q.t)), prev.p])
  open.push({ id: q.id, p: request(q) });
}
// Last, the page closes: the thread's state stream ends here. Its events come as the state changes,
// so how many there are is timing: they are validated, not counted.
await Promise.all(open.filter((o) => !isState(o)).map((o) => o.p));
for (const o of open.filter(isState)) leaving.get(o.id)?.();
await Promise.all(open.map((o) => o.p));

async function request(q) {
  const abort = new AbortController();
  let left = false;
  leaving.set(q.id, () => ((left = true), abort.abort()));
  // Our client (it uses the thread routes) recorded its runs at /agent before they moved to the
  // thread's own route; a plain AG-UI client's runs stay at /agent.
  const path = q.path === "/agent" && threadClient ? `/threads/${encodeURIComponent(JSON.parse(q.body).threadId)}/runs` : q.path;
  const res = await fetch(base + path, {
    method: q.method,
    headers: q.body ? { "content-type": "application/json", accept: "text/event-stream" } : { accept: "text/event-stream" },
    body: q.body,
    signal: abort.signal,
  }).catch((e) => {
    if (left) return null; // the page closed first
    throw e;
  });
  if (!res) return;
  if (!res.ok) {
    problems.push(`${q.method} ${q.path}: ${res.status} ${await res.text()}`);
    return;
  }
  // Expected: the row's own expect/expectStatus, else what the recording got back.
  const recorded = rows.filter((r) => r.id === q.id && r.dir === "res");
  const status = q.expectStatus ?? recorded[0]?.status; // no recorded body (a 204): it must succeed
  if (status === undefined ? !res.ok : status !== res.status)
    problems.push(`${q.method} ${q.path}: status ${res.status}, expected ${status ?? "success"}`);
  if (res.status === 204) return;
  if (!res.headers.get("content-type")?.includes("text/event-stream")) {
    // A thread opened again: the agent sends its commands right after it answers session/load, so whether they
    // are in the state this answer gives is timing, and they are not compared.
    const reopened = (v) => {
      if (q.method !== "POST" || !/^\/threads\/[^/]+$/.test(q.path) || !v?.state) return v;
      const { commands, ...state } = v.state;
      return { ...v, state };
    };
    const body = reopened(await res.json());
    const expect = reopened(q.expect ?? (recorded.length === 1 ? JSON.parse(recorded[0].frame) : undefined));
    // A thread list sent alongside a run: its `running` is timing (the turn may end either side of
    // it, as the replayed agent answers at once), so it is not compared.
    const alongsideRun = reqs.some((r) => r.path.endsWith("/runs") && r.t < endedAt(q.id) && endedAt(r.id) > q.t);
    const listed = (v) => (q.path === "/threads" && alongsideRun && Array.isArray(v) ? v.map(({ running, ...t }) => t) : v);
    const same = (a, b) => JSON.stringify(canonical(listed(a))) === JSON.stringify(canonical(listed(b)));
    if (Array.isArray(expect) || (q.expect === undefined && expect !== undefined)) {
      if (!same(body, expect)) problems.push(`${q.method} ${q.path}: got ${JSON.stringify(body).slice(0, 300)}, expected ${JSON.stringify(expect).slice(0, 300)}`);
    } else
      for (const [k, v] of Object.entries(expect ?? {})) // the keys the row expects
        if (same(body[k], v)) continue;
        else if (process.env.UPDATE_EXPECT && k in body) (q.expect[k] = body[k]), updated.add(q); // a key gone stays a failure
        else problems.push(`${q.method} ${q.path}: ${k} is ${JSON.stringify(body[k])?.slice(0, 300)}, expected ${JSON.stringify(v).slice(0, 300)}`);
    return;
  }
  const want = q.path.endsWith("/state") ? Infinity : closed.get(q.id) ?? Infinity; // a state stream: until the page closes
  const seen = closed.has(q.id) ? [] : live; // a reader the browser left: validated, not compared (a rejoin replays the run)
  let buf = "", n = 0;
  const reader = res.body.getReader();
  read: while (n < want) {
    const { value, done } = await reader.read().catch((e) => {
      if (left) return { done: true }; // the page closed
      throw e;
    });
    if (done) break;
    buf += new TextDecoder().decode(value);
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const data = buf.slice(0, i).split("\n").find((l) => l.startsWith("data: "));
      buf = buf.slice(i + 2);
      if (!data) return;
      const e = JSON.parse(data.slice(6));
      validate(e);
      seen.push(e);
      received.set(q.id, (received.get(q.id) ?? 0) + 1);
      for (const check of [...progress]) check();
      if (++n >= want) break read;
    }
  }
  if (q.path.endsWith("/state") && n === 0) problems.push(`${q.method} ${q.path}: no state snapshot`);
  if (closed.has(q.id)) {
    abort.abort();
    if (n < want && !left) problems.push(`${q.method} ${q.path}: the stream ended after ${n} events, before the browser left (${want})`);
  }}

// What the client sees: conversation events in order, and the state it ends up with. When a
// state update lands is timing (one right after session/new, or right after a prompt's response,
// may come in the run or in the next run's snapshot); where the state ends is not, except for
// state the agent changed after its last turn ended: no later run's snapshot settles it.
const acp = readFileSync(`${dir}/acp.jsonl`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).msg);
const lastTurn = acp.findLastIndex((m) => m.result?.stopReason !== undefined);
const stateKey = { config_option_update: "configOptions", usage_update: "usage", session_info_update: "sessionInfo",
  available_commands_update: "commands", prompt_suggestions_update: "suggestions" };
const unsettled = new Set(acp.slice(lastTurn + 1).map((m) => stateKey[m.params?.update?.sessionUpdate]).filter(Boolean));
function view(events) {
  const out = [];
  let state = {};
  let history = false; // the goldens' session/load replay: a thread's history, which the edge returns, not streams
  let restated = new Set(); // after a MESSAGES_SNAPSHOT: its MCP apps' activities again (agent's restated)
  for (const e of events) {
    const again = e.type === "ACTIVITY_SNAPSHOT" && restated.has(e.messageId);
    if (e.type === "MESSAGES_SNAPSHOT") restated = new Set(e.messages.filter((m) => m.role === "activity" && m.activityType === "mcp-apps").map((m) => m.id));
    else if (!again) restated = new Set();
    if (e.type === "RUN_STARTED" && e.runId === "history") history = true;
    if (e.type === "STATE_SNAPSHOT") state = structuredClone(e.snapshot);
    else if (e.type === "STATE_DELTA")
      for (const op of e.delta) {
        // The bridge sends whole top-level values; anything else would be misapplied here.
        if (op.op !== "add" || !/^\/[^/]+$/.test(op.path) || op.value == null) problems.push(`unexpected state op ${JSON.stringify(op)}`);
        state[op.path.slice(1)] = op.value;
      }
    // The bridge's restatement of the conversation after a steered message, and its MCP apps' activities
    // (agent's session.emit, checked by TestSteeredSnapshot): the goldens are the translator's events,
    // without it.
    else if (e.type !== "MESSAGES_SNAPSHOT" && !again && !history) out.push(JSON.stringify(canonical(e)));
    if (e.type === "RUN_FINISHED" && e.runId === "history") history = false;
  }
  for (const key of unsettled) delete state[key];
  out.push("final state: " + JSON.stringify(canonical(state)));
  return out;
}
const streamed = rows.some((r) => r.path === "/agent" || r.path?.endsWith("/runs") || r.path?.endsWith("/stream"));
// A plain client that left a run never sees the rest of it (no rejoin): its frames are validated,
// and the Go replay test checks the bridge stopped the turn (the recording's session/cancel).
const compared = streamed && (threadClient || closed.size === 0);
const want = !compared ? [] : view(readFileSync(golden, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
const got = !compared ? [] : view(live);
const k = want.findIndex((x, j) => x !== got[j]);
if (k >= 0 || got.length !== want.length) {
  const j = k >= 0 ? k : Math.min(got.length, want.length);
  problems.push(`differs from ${golden} at ${j}:\n    expected: ${want[j]?.slice(0, 400)}\n    live:     ${got[j]?.slice(0, 400)}`);
}

if (updated.size)
  writeFileSync(`${dir}/agui.jsonl`, rows.map((r, i) => (updated.has(r) ? JSON.stringify(r) : lines[i])).join("\n") + "\n");
console.log(problems.length ? `FAIL ${dir}\n  ${problems.join("\n  ")}` : `PASS ${dir}`);
process.exit(problems.length ? 1 : 0);
