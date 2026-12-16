// In a real browser, the demo app replays the bridge's golden output for pi-05-files (Pi Durable ran
// `cat notes/pi-check.txt`, ACP title that command): a stub server sends the run's events, holding the stream just before the
// call's result (what it printed so far has come) until the page has looked. While the call has no
// result its Running line is closed, and opens onto that content, from the activity; once the result comes it says Ran.
// Usage: node packages/ui/scripts/tool-progress-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5294
const STUB = 5394

const events = readFileSync(resolve(root, "internal/agui/testdata/pi-05-files.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const thread = events[0].threadId
const frames = events.map((e) => `data: ${JSON.stringify(e)}`)
// The shell call (ACP kind execute): held just before its result, after what it printed so far.
const call = events.find((e) => e.type === "ACTIVITY_SNAPSHOT" && e.activityType === "acp:tool" && e.content.kind === "execute").content.toolCallId
const half = events.findIndex((e) => e.type === "TOOL_CALL_RESULT" && e.toolCallId === call)
const prompt = "Write notes/pi-check.txt, edit it, then cat it."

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
const line = (page) =>
  page.evaluate(() => {
    const el = [...document.querySelectorAll('[data-slot="trace-line"]')].find((l) => /^(Running|Ran) cat notes\/pi-check\.txt$/.test(l.textContent ?? ""))
    const panel = el?.closest('[data-slot="trace-collapsible"]')?.querySelector('[data-slot="trace-collapsible-content"]')
    return { title: el?.textContent ?? null, status: el?.dataset.status ?? null, open: panel && panel.offsetParent ? panel.textContent : null }
  })
try {
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto(`http://localhost:${PORT}/`)
  const composer = page.getByPlaceholder(/^Send a message/)
  await composer.fill(prompt)
  await composer.press("Enter")
  await page.locator('[data-slot="trace-line"]').filter({ hasText: /^(Running|Ran) cat notes\/pi-check\.txt$/ }).first().waitFor({ timeout: 15000 })
  await page.waitForTimeout(500)
  const closed = await line(page)
  check("while it runs, the call is one closed line", /^Running /.test(closed.title ?? "") && closed.status === "running" && closed.open === null, closed)
  await page.locator('[data-slot="trace-line"]').filter({ hasText: /^Running cat notes/ }).first().click()
  await page.waitForTimeout(400)
  const live = await line(page)
  check("clicked, it opens onto what it printed so far (its acp:tool activity)", /^Running /.test(live.title ?? "") && live.status === "running" && /one\s*three/.test(live.open ?? ""), live)
  release()
  await page.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"]'), null, { timeout: 15000 })
  await page.waitForTimeout(300)
  // The turn's three calls are one run of steps (their activities don't split it), folded to one line once done, as on
  // reload; opened, the shell call's line says Ran, itself folded.
  const runs = await page.locator('[data-slot="aui_chain-of-thought"] > [data-slot="trace-collapsible"] > [data-slot="trace-collapsible-trigger"]').allTextContents()
  check("once done, the turn's calls fold to one line, as on reload", runs.length === 1 && !/cat notes/.test(runs[0]), runs)
  await page.locator('[data-slot="aui_chain-of-thought"] > [data-slot="trace-collapsible"] > [data-slot="trace-collapsible-trigger"]').first().click()
  await page.waitForTimeout(400)
  const done = await line(page)
  check("once its result comes, it says Ran and folds", /^Ran /.test(done.title ?? "") && done.status === null && done.open === null, done)
} finally {
  await browser.close()
  vite.kill()
  stub.close()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
