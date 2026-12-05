// The checks' sandbox origin: the harness-ui command as the host it is, serving basic-host's sandbox
// proxy page at sandbox.<its host>. Its harness is the
// replay agent on a recording, so no model runs; the checks stub the agent's routes in the browser
// and use only the sandbox. Needs Go.
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
// Its own port, not the CLI's default, so a CLI running beside the checks doesn't clash; the checks'
// UI is given it as VITE_SANDBOX_URL.
const PORT = 8199
export const SANDBOX_URL = `http://sandbox.localhost:${PORT}/sandbox.html`

export async function startSandbox() {
  const cli = spawn("go", ["run", "./cmd/harness-ui", "-addr", `:${PORT}`, "--", "node", "traffic/replay-agent.mjs", "traffic/claude-30-mcp-app/acp.jsonl"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true, // go run's child too, on stop
  })
  let log = ""
  await new Promise((ok, fail) => {
    const seen = (d) => {
      log += d
      if (log.includes("harness-ui on")) ok()
    }
    cli.stdout.on("data", seen)
    cli.stderr.on("data", seen)
    cli.on("exit", (code) => fail(new Error(`harness-ui exited (${code}):\n${log}`)))
  })
  for (let i = 0; i < 50; i++) {
    if (await fetch(`http://localhost:${PORT}/agent/health`).then((r) => r.ok, () => false)) break
    await new Promise((r) => setTimeout(r, 100))
  }
  return { log: () => log, stop: () => { try { process.kill(-cli.pid) } catch {} } }
}
