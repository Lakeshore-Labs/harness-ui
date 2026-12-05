// ACP stdio tap: sits between a client (the bridge) and an ACP agent, logs every
// JSON-RPC line both ways, changes nothing.
// usage: node acp-tap.mjs <out.jsonl> <agent-command> [args...]
// line: {"t": ms, "pid": agent pid, "dir": "c2a"|"a2c", "msg": <json-rpc message>}
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { scrub } from "./scrub.mjs";

const [out, cmd, ...args] = process.argv.slice(2);
const agent = spawn(cmd, args, { stdio: ["pipe", "pipe", "inherit"] });
const log = (dir, line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { msg = { raw: line }; }
  // pid: one bridge may run several agent processes (one per session) into the same file.
  appendFileSync(out, scrub(JSON.stringify({ t: Date.now(), pid: agent.pid, dir, msg })) + "\n");
};

createInterface({ input: process.stdin }).on("line", (l) => { log("c2a", l); agent.stdin.write(l + "\n"); });
createInterface({ input: agent.stdout }).on("line", (l) => { log("a2c", l); process.stdout.write(l + "\n"); });
process.stdin.on("end", () => agent.stdin.end());
agent.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => agent.kill(s));
