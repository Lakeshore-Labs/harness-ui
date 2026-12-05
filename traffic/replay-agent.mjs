// Fake ACP agent: replays a recorded harness (<scenario>/acp.jsonl) over stdio, so a bridge
// can be tested without a model. usage: node replay-agent.mjs <acp.jsonl>
// It walks the recording in order:
//   agent->client lines are sent; a response carries the live id of the request it answers.
//   client->agent lines are awaited: the live message with the same method (a request or
//   notification), or the response to the same agent request id.
// A bridge that calls ACP differently from the recording stalls here, on purpose: at the end
// it prints "done" on stderr, which the Go replay test requires.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const recorded = readFileSync(process.argv[2], "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
// session/list is a read with no effect on anything else, and when a page lists its threads is the
// page's own timing: it is answered whenever it comes, with the recorded answers in turn (the last
// one again once they run out; an empty list if the recording has none), not walked in order.
// Request ids are per side (the client's and the agent's count apart), so a list's answer is the
// agent's response to the client's list request id, not any message with that id.
const listIds = new Set(recorded.filter(({ dir, msg }) => dir === "c2a" && msg.method === "session/list").map(({ msg }) => msg.id));
const isListAnswer = ({ dir, msg }) => dir === "a2c" && msg.method === undefined && listIds.has(msg.id);
const lists = recorded.filter(isListAnswer).map(({ msg }) => msg);
const script = recorded.filter((r) => !(r.dir === "c2a" && r.msg.method === "session/list") && !isListAnswer(r));
let listed = 0;
const send = (m) => process.stdout.write((m.raw !== undefined ? m.raw : JSON.stringify(m)) + "\n");
const matches = (rec, live) =>
  rec.method !== undefined ? live.method === rec.method : live.method === undefined && live.id === rec.id;

const inbox = []; // live messages not awaited yet
let waiting = null; // { rec, resolve }
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "session/list") {
    const answer = lists[Math.min(listed++, lists.length - 1)] ?? { jsonrpc: "2.0", result: { sessions: [] } };
    return send({ ...answer, id: m.id });
  }
  if (waiting && matches(waiting.rec, m)) {
    const { resolve } = waiting;
    waiting = null;
    resolve(m);
  } else inbox.push(m);
});
const receive = (rec) => {
  const k = inbox.findIndex((m) => matches(rec, m));
  if (k >= 0) return Promise.resolve(inbox.splice(k, 1)[0]);
  return new Promise((resolve) => (waiting = { rec, resolve }));
};

const liveId = new Map(); // recorded client request id -> live id
for (const { dir, msg } of script) {
  if (dir === "c2a") {
    const m = await receive(msg);
    if (msg.method !== undefined && msg.id !== undefined) liveId.set(msg.id, m.id);
  } else if (msg.method === undefined && msg.id !== undefined) {
    send({ ...msg, id: liveId.get(msg.id) ?? msg.id });
  } else {
    send(msg);
  }
}
process.stderr.write("done\n");
process.stdin.on("end", () => process.exit(0)); // done: stay up until the bridge closes stdin
