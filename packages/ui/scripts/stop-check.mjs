// In a real browser, the demo app replays traffic/claude-36-stop-terminal (Claude Code ran a slow shell loop, and the
// user pressed Stop while it ran): a stub server sends each run as recorded, holding the second run's stream where the
// page pressed Stop until the page cancels, then the rest (the terminal's exit, the call's result, RUN_FINISHED
// cancelled), as the bridge did. react-ag-ui ignores a run's events once it is stopped, so the terminal must end on the
// page's own Stop, as Zed marks a cancelled turn's open calls Canceled: its Tool line says it failed to run, never a
// spinner after Stop.
// Usage: node packages/ui/scripts/stop-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5299
const STUB = 5398

const rows = readFileSync(resolve(root, "traffic/claude-36-stop-terminal/agui.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const reqs = rows.filter((r) => r.dir === "req")
const frames = (id) => rows.filter((r) => r.id === id && r.dir === "res").map((r) => r.frame)
const created = reqs.find((q) => q.method === "POST" && q.path === "/threads").id
const thread = JSON.parse(frames(created).join("")).id
const runReqs = reqs.filter((q) => q.path === `/threads/${thread}/runs`)
const cancelAt = reqs.find((q) => q.path.startsWith(`/threads/${thread}/cancel`)).t
const prompt = JSON.parse(runReqs[0].body).messages.at(-1).content
// Each run's frames, the stopped one split where the page cancelled.
const runs = runReqs.map((q) => {
  const res = rows.filter((r) => r.id === q.id && r.dir === "res")
  return { before: res.filter((r) => r.t < cancelAt).map((r) => r.frame), after: res.filter((r) => r.t >= cancelAt).map((r) => r.frame) }
})
const state = frames(reqs.find((q) => q.path === `/threads/${thread}/state`).id)

let cancelled
const cancelledP = new Promise((r) => (cancelled = r))
let served = 0
const stub = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/^\/agent/, "")
  const json = (v, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(v)))
  if (req.method === "GET" && path === "/threads") return json([])
  if (req.method === "GET" && (path === "/options" || path === "/capabilities")) return json({}, 501)
  if (req.method === "POST" && path === "/threads") return json({ id: thread })
  if (path.startsWith(`/threads/${thread}/cancel`)) return cancelled(), json({})
  const sse = () => res.writeHead(200, { "content-type": "text/event-stream" })
  if (path === `/threads/${thread}/state`) return sse(), state.forEach((f) => res.write(`${f}\n\n`))
  if (req.method === "POST" && path === `/threads/${thread}/runs`) {
    const run = runs[served++]
    if (!run) return json({ error: "no run" }, 409)
    sse()
    for (const f of run.before) res.write(`${f}\n\n`)
    if (!run.after.length) return res.end()
    void cancelledP.then(() => {
      for (const f of run.after) res.write(`${f}\n\n`)
      res.end()
    })
    return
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
try {
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto(`http://localhost:${PORT}/`)
  const composer = page.getByPlaceholder(/^Send a message/)
  await composer.fill(prompt)
  await composer.press("Enter")
  const allow = page.getByRole("button", { name: /^(Yes|Approve)$/ }).first()
  await allow.waitFor({ timeout: 15000 })
  await allow.click()
  // The command's Tool line (tool.tsx) runs: "Running …", shimmering.
  await page.locator('[data-slot="trace-line"][data-status="running"]').filter({ hasText: /^Running / }).first().waitFor({ timeout: 15000 })
  // One call, one place: the running line, closed, opens onto what the command prints, with no terminal block of its own.
  const running = page.locator('[data-slot="trace-line"][data-status="running"]').filter({ hasText: /^Running / }).first()
  check("while it runs, the command is one closed line", !(await page.getByText(/line 1/).first().isVisible().catch(() => false)), await running.textContent())
  await running.click()
  await page.getByText(/line 1/).first().waitFor({ timeout: 15000 }).catch(() => {})
  const live = await page.evaluate(() => {
    const line = [...document.querySelectorAll('[data-slot="trace-line"]')].find((el) => /^Running /.test(el.textContent ?? ""))
    const panel = line?.closest('[data-slot="trace-collapsible"]')?.querySelector('[data-slot="trace-collapsible-content"]')
    return { open: panel?.textContent ?? null, blocks: document.querySelectorAll('[data-slot="code-block"]').length - (panel?.querySelectorAll('[data-slot="code-block"]').length ?? 0) }
  })
  check("clicked, it opens onto what the command prints, and nothing else shows it", /line 1/.test(live.open ?? "") && live.blocks === 0, live)
  await page.getByRole("button", { name: /^(Stop|Cancel)/ }).first().click()
  await page.waitForTimeout(1500) // the rest of the run, which the page ignores
  const lines = await page.locator('[data-slot="trace-line"]').evaluateAll((els) => els.map((el) => ({ status: el.dataset.status, text: el.textContent })))
  check(
    "after Stop, the running command's line shows it stopped, not running",
    lines.some((l) => l.status === "error" && /^Failed to run /.test(l.text ?? "")) && !lines.some((l) => l.status === "running"),
    lines,
  )
  const stopped = await page.locator('[data-slot="marker"]').filter({ hasText: /^Stopped$/ }).count()
  check("the stopped turn is marked with a Marker note", stopped === 1, stopped)
} finally {
  await browser.close()
  vite.kill()
  stub.close()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
