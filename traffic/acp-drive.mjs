// Minimal ACP client for recording harness-side traffic without a bridge
// (used for features the Python bridge can't advertise, e.g. subagents).
// usage: node acp-drive.mjs <out.jsonl> <cwd> <prompt> <agent-command> [args...]
// Answers permission requests with the first allow option, declines elicitation.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const [out, cwd, prompt, ...agentCmd] = process.argv.slice(2);
const tap = fileURLToPath(new URL("./acp-tap.mjs", import.meta.url));
const agent = spawn("node", [tap, out, ...agentCmd], { stdio: ["pipe", "pipe", "inherit"] });

let nextId = 0;
const pending = new Map();
const send = (msg) => agent.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const request = (method, params) =>
  new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); send({ id, method, params }); });

createInterface({ input: agent.stdout }).on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id !== undefined && !m.method) return pending.get(m.id)?.(m.result ?? m.error);
  if (m.method === "session/request_permission") {
    const opt = m.params.options.find((o) => o.kind.startsWith("allow")) ?? m.params.options[0];
    send({ id: m.id, result: { outcome: { outcome: "selected", optionId: opt.optionId } } });
  } else if (m.method === "elicitation/create") {
    send({ id: m.id, result: { action: "decline" } });
  } else if (m.id !== undefined) {
    send({ id: m.id, error: { code: -32601, message: "not supported by acp-drive" } });
  }
});

await request("initialize", {
  protocolVersion: 1,
  // Default: what our bridge needs; ACP_CAPS (JSON) overrides, e.g. to mirror Zed's client.
  clientCapabilities: process.env.ACP_CAPS ? JSON.parse(process.env.ACP_CAPS) : { subagents: {}, elicitation: { form: {} } },
});
const { sessionId } = await request("session/new", { cwd, mcpServers: [] });
// ACP_CONFIG (JSON {configId: value}) sets session config options before the prompt.
for (const [configId, value] of Object.entries(JSON.parse(process.env.ACP_CONFIG ?? "{}"))) {
  await request("session/set_config_option", { sessionId, configId, value });
}
const result = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
console.log("stopReason:", result?.stopReason ?? JSON.stringify(result));
agent.stdin.end();
agent.kill();
