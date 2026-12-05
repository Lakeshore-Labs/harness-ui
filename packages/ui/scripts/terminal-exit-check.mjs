// In a real browser, the demo app replays the bridge's golden output for three commands: a stub server sends each
// run's events, the next run when the page answers an approval. A command's line, opened, shows what it printed and
// how it ended in its Code Block's header, as the TerminalBlock before it showed it: "exit 0" (claude-23-live-output,
// a loop printing five lines); "exit 1", the block destructive and the line "Failed to run" (claude-39-failed-command,
// `ls /does-not-exist`); its working directory (codex-02-approve: Codex's terminal names its cwd, after an approval).
// Usage: node packages/ui/scripts/terminal-exit-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5287
const STUB = 5387

// A golden's runs, each its events from RUN_STARTED to RUN_FINISHED.
const runsOf = (name) => {
  const events = readFileSync(resolve(root, `internal/agui/testdata/${name}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  const runs = []
  for (const e of events) (e.type === "RUN_STARTED" ? runs.push([e]) : runs.at(-1).push(e))
  return { thread: events[0].threadId, runs }
}
let current = { thread: "", runs: [] }
let served = 0
const stub = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/^\/agent/, "")
  const json = (v, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(v)))
  if (req.method === "GET" && path === "/threads") return json([])
  if (req.method === "GET" && (path === "/options" || path === "/capabilities")) return json({}, 501)
  if (req.method === "POST" && path === "/threads") return json({ id: current.thread })
  if (path === `/threads/${current.thread}/state`) return res.writeHead(200, { "content-type": "text/event-stream" }), undefined
  if (req.method === "POST" && path === `/threads/${current.thread}/runs`) {
    const run = current.runs[served++]
    if (!run) return json({ error: "no run" }, 409)
    res.writeHead(200, { "content-type": "text/event-stream" })
    for (const e of run) res.write(`data: ${JSON.stringify(e)}\n\n`)
    return res.end()
  }
  json({}, 404)
})
await new Promise((ok) => stub.listen(STUB, ok))

const vite = spawn("./node_modules/.bin/vite", ["--port", String(PORT), "--strictPort"], {
  cwd: resolve(root, "apps/web"),
  env: { ...process.env, AGENT_URL: `http://localhost:${STUB}` },
  stdio: ["ignore", "pipe", "pipe"],
})
process.on("exit", () => vite.kill()) // also when the check fails before its finally: no Vite left holding the port
await new Promise((ok, fail) => {
  vite.stdout.on("data", (d) => String(d).includes("ready in") && ok())
  vite.on("exit", (code) => fail(new Error(`vite exited (${code})`)))
})
const browser = await chromium.launch({ channel: "chrome" })
let failed = 0
const check = (name, ok, got) => {
  if (!ok) failed++
  console.log(`${ok ? "PASS" : "FAIL"} ${name}\n     got ${JSON.stringify(got)}`)
}
// Plays one golden: sends a message, answers an approval if one comes, opens the command's line and reads its block.
const play = async (name, line) => {
  current = runsOf(name)
  served = 0
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto(`http://localhost:${PORT}/`)
  const composer = page.getByPlaceholder(/^Send a message/)
  await composer.fill("Run it.")
  await composer.press("Enter")
  if (current.runs.length > 1) {
    const yes = page.getByRole("button", { name: /^(Yes|Approve|Allow)/ }).first()
    await yes.waitFor({ timeout: 15000 })
    await yes.click()
  }
  const ran = page.locator('[data-slot="trace-line"]').filter({ hasText: line }).first()
  await ran.waitFor({ timeout: 15000 })
  await ran.click()
  await page.waitForTimeout(400)
  const block = await ran.evaluate((el) => {
    // The output's block: the last in the panel, under the command's (CommandBlock).
    const b = [...(el.closest('[data-slot="trace-collapsible"]')?.querySelectorAll('[data-slot="code-block"]') ?? [])].at(-1)
    return { title: el.textContent, variant: b?.dataset.variant ?? null, header: b?.querySelector('[data-slot="code-block-header"]')?.textContent ?? null, text: b?.textContent ?? null }
  })
  await page.close()
  return block
}
try {
  const ok = await play("claude-23-live-output", /^Ran /)
  check("a command that exited 0: what it printed, and exit 0 in the header", /exit 0/.test(ok.header ?? "") && /line 1/.test(ok.text ?? "") && ok.variant === "default", ok)
  const bad = await play("claude-39-failed-command", /^Failed to run /)
  check("a command that exited 1: Failed to run, exit 1 in the header, the block destructive", /exit 1/.test(bad.header ?? "") && /No such file/.test(bad.text ?? "") && bad.variant === "destructive", bad)
  const cwd = await play("codex-02-approve", /^Ran /)
  check("a terminal that names its working directory shows it in the header", /\/home\/user\/project\/workspace/.test(cwd.header ?? "") && /exit 0/.test(cwd.header ?? ""), cwd)
} finally {
  await browser.close()
  vite.kill()
  stub.close()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
