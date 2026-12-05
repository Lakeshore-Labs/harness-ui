// What a recording must not carry: this checkout's path, the home directory, real emails, and what of its user's setup
// the agent offers beyond its generic built-ins (builtins.json): slash commands for the user's own skills and
// plugins, and the plugins' agents in its agent picker.
// Replay matches messages by method, so scrubbed paths replay the same.
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import builtins from "./builtins.json" with { type: "json" };

const repo = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
// A path as Claude Code names a directory after it (its per-project temp and config dirs): each
// character but a letter or digit a dash, as in /private/tmp/claude-501/-Users-me-src-app/tasks.
const dashed = (p) => p.replace(/[^A-Za-z0-9]/g, "-");

const commands = new Set(builtins.commands), agents = new Set(builtins.agents);
const isCommands = (v) => Array.isArray(v) && v.length > 0 && v.every((c) => typeof c?.name === "string");
// The value with every command list cut to the built-in commands (an ACP `availableCommands` list, an AG-UI state's
// `commands` or a JSON Patch on `/commands`) and the agent picker (the config option of id `agent`) cut to the
// built-in agents, also inside JSON held as a string (a request body, an event's data line). The value itself where
// there is nothing to cut.
function keepBuiltins(v) {
  if (typeof v === "string") {
    const data = /(^|\n)data: /.test(v) && v.split("\n").map((l) => (l.startsWith("data: ") ? "data: " + keepBuiltins(l.slice(6)) : l)).join("\n");
    if (data && data !== v) return data;
    if (!/^\s*[[{]/.test(v)) return v;
    try {
      const inner = JSON.parse(v), out = keepBuiltins(inner);
      return out === inner ? v : JSON.stringify(out);
    } catch {
      return v;
    }
  }
  if (Array.isArray(v)) {
    const out = v.map(keepBuiltins);
    return out.every((x, i) => x === v[i]) ? v : out;
  }
  if (v === null || typeof v !== "object") return v;
  let changed = false;
  const out = Object.fromEntries(
    Object.entries(v).map(([k, x]) => {
      const list = (k === "availableCommands" || k === "commands" || (k === "value" && String(v.path).startsWith("/commands"))) && isCommands(x);
      const picker = k === "options" && v.id === "agent" && Array.isArray(x);
      const y = list ? x.filter((c) => commands.has(c.name)) : picker ? x.filter((o) => agents.has(o?.value)) : keepBuiltins(x);
      if (list || picker ? y.length !== x.length : y !== x) changed = true;
      return [k, y];
    }),
  );
  return changed ? out : v;
}

export const scrub = (s) => {
  try {
    const v = JSON.parse(s), out = keepBuiltins(v);
    if (out !== v) s = JSON.stringify(out);
  } catch {}
  return s.replaceAll(repo, "/work/harness-ui")
    .replaceAll(homedir(), "/home/dev")
    .replaceAll(dashed(repo), dashed("/work/harness-ui"))
    .replaceAll(dashed(homedir()), dashed("/home/dev"))
    .replace(/[\w.%+-]+@(?!example\.com\b)[A-Za-z][\w-]*(\.[\w-]+)*\.[a-z]{2,}\b/g, "user@example.com");
};
