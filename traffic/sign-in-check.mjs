// Signing an agent in through the bridge as a recording (<scenario>/acp.jsonl) shows it, for any
// harness. With the recording's authenticate: a session it refused is refused (401), then POST
// /auth with that method, each thing the agent asks (a link, a form) answered as the recording
// answered it, ends as the agent answered. Without (a terminal sign-in, which ACP keeps out of its traffic): the agent's
// first terminal method runs TestSignIn's stand-in login, which gets the code typed and signs in.
// usage: node sign-in-check.mjs <scenario-dir> <bridge-base-url>
import { readFileSync } from "node:fs";

const [dir, base] = process.argv.slice(2);
const recorded = readFileSync(`${dir}/acp.jsonl`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const sent = (side, test) => recorded.filter((r) => r.dir === side && test(r.msg)).map((r) => r.msg);
const post = (path, body) => fetch(base + path, { method: "POST", body: JSON.stringify(body) });
const problems = [];

const auth = sent("c2a", (m) => m.method === "authenticate")[0];
if (auth) {
  if (sent("a2c", (m) => m.error?.code === -32000 && m.id !== auth.id).length) {
    const r = await post("/threads", {});
    if (r.status !== 401) problems.push(`POST /threads: ${r.status}, want 401`);
  }
  // The recorded asks, each answered by what the page answered it (none: it never did). Asks sent
  // together may arrive in either order, so each live one is the recorded one asking the same.
  const asks = sent("a2c", (m) => m.method === "elicitation/create");
  const answer = (id) => sent("c2a", (m) => m.method === undefined && m.id === id)[0]?.result;
  const same = (a, b) => a.mode === b.mode && a.message === b.message && a.elicitationId === b.elicitationId;
  const want = sent("a2c", (m) => m.method === undefined && m.id === auth.id)[0];
  let n = 0;
  const got = await read(await post("/auth", auth.params), (m) => {
    if (m.method !== "elicitation/create") return;
    n++;
    const i = asks.findIndex((r) => same(r.params, m.params));
    if (i < 0) return void problems.push(`unrecorded ask ${JSON.stringify(m.params)}`);
    const recorded = answer(asks.splice(i, 1)[0].id);
    return recorded && post(`/auth/elicitations/${m.id}`, recorded);
  });
  if (asks.length) problems.push(`${n} asks, want ${n + asks.length}`);
  const end = got.at(-1);
  if (JSON.stringify([end?.result, end?.error]) !== JSON.stringify([want.result, want.error]))
    problems.push(`authenticate ended ${JSON.stringify(end)}, want ${JSON.stringify(want)}`);
} else {
  // TestSignIn's stand-in prints "Paste code here", reads the code, prints "got <code>" and exits 0.
  const terminal = sent("a2c", (m) => m.result?.authMethods)[0]?.result.authMethods.find((m) => m.type === "terminal");
  if (!terminal) {
    console.log(JSON.stringify({ ok: false, problems: ["the recording has neither authenticate nor a terminal method"] }));
    process.exit(1);
  }
  const got = await read(await post("/auth/terminal", { methodId: terminal.id }), (m, all) =>
    m.output?.includes("Paste code") && post(`/auth/terminal/${all[0].id}/input`, { text: "CODE" }),
  );
  if (!got.some((m) => m.output?.includes("got CODE")) || got.at(-1)?.result === undefined)
    problems.push(`terminal sign-in: ${JSON.stringify(got)}`);
}
console.log(JSON.stringify({ ok: problems.length === 0, problems }));
process.exit(problems.length ? 1 : 0);

// The response's lines, each answered by on as it comes.
async function read(response, on) {
  const all = [];
  let buffer = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const parts = (buffer + chunk).split("\n");
    buffer = parts.pop();
    for (const line of parts.filter(Boolean)) {
      all.push(JSON.parse(line));
      await on(all.at(-1), all);
    }
  }
  return all;
}
