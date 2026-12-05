// In a real browser, the demo app replays traffic/claude-16-plan (Claude Code made three tasks and worked through
// them, each a plan_update): a stub server sends the run as recorded. The plan is shadcn.io's Plan: one line,
// "Plan" and "N of M done", open while the turn runs onto a line per entry that says its state in words; once the
// turn ends it folds, and every entry says Done.
// Usage: node packages/ui/scripts/plan-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5295
const STUB = 5395

const rows = readFileSync(resolve(root, "traffic/claude-16-plan/agui.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const runReq = rows.find((r) => r.dir === "req" && r.method === "POST" && r.path === "/agent")
const body = JSON.parse(runReq.body)
const thread = body.threadId
const prompt = body.messages.at(-1).content
const frames = rows.filter((r) => r.id === runReq.id && r.dir === "res").map((r) => r.frame)
const half = frames.findIndex((f) => /"status":"in_progress/.test(f)) + 1 // up to the first entry in progress

let release
const released = new Promise((r) => (release = r))
const stub = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/^\/agent/, "")
  const json = (v, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(v)))
  if (req.method === "GET" && path === "/threads") return json([])
  if (req.method === "GET" && (path === "/options" || path === "/capabilities")) return json({}, 501)
  if (req.method === "POST" && path === "/threads") return json({ id: thread })
  if (path === `/threads/${thread}/state`) return res.writeHead(200, { "content-type": "text/event-stream" }), undefined
  if (req.method === "POST" && path === `/threads/${thread}/runs`) {
    res.writeHead(200, { "content-type": "text/event-stream" })
    for (const f of frames.slice(0, half)) res.write(`${f}\n\n`)
    void released.then(() => {
      for (const f of frames.slice(half)) res.write(`${f}\n\n`)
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
const plan = (page) =>
  page.evaluate(() => {
    const head = [...document.querySelectorAll('[data-slot="trace-line"]')].find((el) => /^Plan/.test(el.textContent ?? ""))
    const box = head?.closest('[data-slot="trace-collapsible"]')
    const panel = box?.querySelector('[data-slot="trace-collapsible-content"]')
    const steps = [...(panel?.querySelectorAll('[data-slot="trace-line"]') ?? [])].filter((el) => el.offsetParent)
    return { head: head?.textContent ?? null, running: head?.dataset.status ?? null, steps: steps.map((el) => [el.dataset.status ?? null, el.textContent]) }
  })
try {
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto(`http://localhost:${PORT}/`)
  const composer = page.getByPlaceholder(/^Send a message/)
  await composer.fill(prompt)
  await composer.press("Enter")
  await page.locator('[data-slot="trace-line"]').filter({ hasText: /^Plan/ }).first().waitFor({ timeout: 15000 })
  await page.waitForTimeout(300)
  const live = await plan(page)
  check(
    "while the turn runs, the plan's line counts what's done and is open onto its entries, the one in progress running",
    live.running === "running" && live.steps.length === 3 &&
      live.head === `Plan${live.steps.filter(([s, t]) => s === null && /^Done: /.test(t)).length} of 3 done` &&
      live.steps.filter(([s, t]) => s === "running" && /^In progress: /.test(t)).length === 1 &&
      live.steps.every(([s, t]) => (s === "pending") === /^Not started: /.test(t)),
    live,
  )
  release()
  await page.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"]'), null, { timeout: 15000 })
  await page.waitForTimeout(300)
  const after = await plan(page)
  check("once the turn ends, it says 3 of 3 done and folds", /^Plan3 of 3 done$/.test(after.head ?? "") && after.running === null && after.steps.length === 0, after)
  await page.locator('[data-slot="trace-line"]').filter({ hasText: /^Plan/ }).first().click()
  await page.waitForTimeout(300)
  const opened = await plan(page)
  // The answer's haiku is three lines a single newline apart: each its own line (remark-breaks).
  const breaks = await page.evaluate(() => [...document.querySelectorAll("blockquote")].find((b) => /Goroutines spring up/.test(b.textContent ?? ""))?.querySelectorAll("br").length ?? -1)
  check("a single newline in an answer is a line break", breaks === 2, breaks)
  check("opened, every entry says Done", opened.steps.length === 3 && opened.steps.every(([s, t]) => s === null && /^Done: /.test(t)), opened)
} finally {
  await browser.close()
  vite.kill()
  stub.close()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
