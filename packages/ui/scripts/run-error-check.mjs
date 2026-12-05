// In a real browser, the demo app talks to a stub of the bridge's routes: a run that fails (AG-UI's RUN_ERROR, as
// a model's refusal ends one) says so once, in the thread's error callout above the composer, as Zed shows a failed
// turn (thread_view.rs:14506@2664a0a), not again in its message; and a failed compaction (the bridge's acp:compaction)
// is Zed's "Compaction Failed" entry, its error as given in the details it opens onto (:5201, :5236-5246).
// Scripted: no recording has either yet.
// Usage: node packages/ui/scripts/run-error-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5285
const STUB = 5385
const thread = "error-thread"
const REFUSED = "The model stopped: RECITATION"
const COMPACTION = "Compaction failed: Nothing to compact (session too small)"
const runs = [
  [{ type: "RUN_STARTED", threadId: thread, runId: "r1" }, { type: "RUN_ERROR", message: REFUSED }],
  [
    { type: "RUN_STARTED", threadId: thread, runId: "r2" },
    { type: "ACTIVITY_SNAPSHOT", messageId: "compaction-r2", activityType: "acp:compaction", content: { status: "failed", error: COMPACTION } },
    { type: "RUN_FINISHED", threadId: thread, runId: "r2", outcome: { type: "success" } },
  ],
]
let served = 0
const stub = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/^\/agent/, "")
  const json = (v, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(v)))
  if (req.method === "GET" && path === "/threads") return json([])
  if (req.method === "GET" && (path === "/options" || path === "/capabilities")) return json({}, 501)
  if (req.method === "POST" && path === "/threads") return json({ id: thread })
  if (path === `/threads/${thread}/state`) return res.writeHead(200, { "content-type": "text/event-stream" }), undefined
  if (req.method === "POST" && path === `/threads/${thread}/runs`) {
    const run = runs[served++]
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
const count = (text, part) => text.split(part).length - 1
try {
  const p = await browser.newPage()
  p.on("pageerror", (e) => console.log("page error:", e.message))
  await p.goto("about:blank")
  await p.goto(`http://localhost:${PORT}/`)
  const composer = p.getByPlaceholder(/^Send a message/)
  await composer.fill("Write it out.")
  await composer.press("Enter")
  await p.getByText(REFUSED).first().waitFor({ timeout: 15000 })
  await p.waitForTimeout(800)
  const first = await p.evaluate(() => document.body.innerText)
  const inBanner = await p.locator('[role="alert"]').filter({ hasText: REFUSED }).count()
  check("a failed run says so once, in the thread's callout, not again in its message", count(first, REFUSED) === 1 && inBanner === 1, { times: count(first, REFUSED), inBanner })
  await composer.fill("Compact the context.")
  await composer.press("Enter")
  const header = p.getByText("Compaction Failed", { exact: true })
  await header.waitFor({ timeout: 15000 })
  await header.click()
  await p.waitForTimeout(600)
  const second = await p.evaluate(() => document.body.innerText)
  check(
    "a failed compaction is Zed's \"Compaction Failed\", its error as given, once, in what it opens onto",
    count(second, COMPACTION) === 1 && !/Context compaction failed/.test(second),
    second.split("\n").filter((l) => /ompaction/.test(l)),
  )
} finally {
  await browser.close()
  vite.kill()
  stub.close()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
