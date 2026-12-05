// In a real browser, the demo app (with artifacts) talks to a stub of the bridge's routes, in two runs of the page:
// - the bridge's golden output for claude-27-artifact (Claude Code made a "Hello" web page with the page's artifact
//   tool, then updated it), each run as the page asks for it: opened from its card, the artifact is shadcn.io's
//   Artifact, its title and "Web page · N lines" in the header with its actions named, the page in its Web Preview;
// - a scripted run calling the artifact tool with a page that logs "ready" and "click" (no recording's page logs):
//   the Web Preview's console shows what the page logged, in order.
// Usage: node packages/ui/scripts/artifact-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5286
const STUB = 5386
const thread = "artifact-thread"
const page = `<!doctype html><html><body><button id="b">Press</button><script>
console.log("ready"); document.getElementById("b").onclick = () => console.log("click");
</script></body></html>`
const args = JSON.stringify({ title: "Press page", type: "html", content: page })
const runs = [
  [
    { type: "RUN_STARTED", threadId: thread, runId: "r1" },
    { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "artifact" },
    { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: args },
    { type: "TOOL_CALL_END", toolCallId: "c1" },
    { type: "RUN_FINISHED", threadId: thread, runId: "r1", outcome: { type: "success" } },
  ],
  [
    { type: "RUN_STARTED", threadId: thread, runId: "r2" },
    { type: "TEXT_MESSAGE_START", messageId: "m2", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m2", delta: "Made it." },
    { type: "TEXT_MESSAGE_END", messageId: "m2" },
    { type: "RUN_FINISHED", threadId: thread, runId: "r2", outcome: { type: "success" } },
  ],
]
// claude-27's runs, from its golden (each RUN_STARTED to its RUN_FINISHED).
const golden = readFileSync(resolve(root, "internal/agui/testdata/claude-27-artifact.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const recorded = []
for (const e of golden) (e.type === "RUN_STARTED" ? recorded.push([e]) : recorded.at(-1).push(e))
let current = { thread, runs }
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
const header = (p) =>
  p.evaluate(() => ({
    title: document.querySelector('[data-slot="artifact-title"]')?.textContent,
    about: document.querySelector('[data-slot="artifact-description"]')?.textContent,
    actions: [...document.querySelectorAll('[data-slot="artifact-action"], [data-slot="artifact-close"]')].map((b) => b.getAttribute("aria-label")),
  }))
// Opens the app, sends a message, and waits until the page's runs are all served and the turn ends.
const play = async (scenario, card) => {
  current = scenario
  served = 0
  const p = await browser.newPage({ viewport: { width: 1400, height: 860 } })
  p.on("pageerror", (e) => console.log("page error:", e.message))
  await p.goto("about:blank")
  await p.goto(`http://localhost:${PORT}/`)
  const composer = p.getByPlaceholder(/^Send a message/)
  await composer.fill("Make me a page.")
  await composer.press("Enter")
  for (let i = 0; i < 100 && served < scenario.runs.length; i++) await p.waitForTimeout(150)
  await p.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"]'), null, { timeout: 20000 })
  await p.getByText(card, { exact: true }).last().click()
  await p.locator('[data-slot="web-preview-body"] iframe').waitFor({ timeout: 10000 })
  await p.waitForTimeout(800)
  return p
}
try {
  const hello = await play({ thread: golden[0].threadId, runs: recorded }, "Hello")
  const h = await header(hello)
  const frame = hello.frames().find((f) => f !== hello.mainFrame() && f.url() === "about:srcdoc")
  const shown = await frame?.locator("h1").textContent()
  const mode = await frame?.evaluate(() => document.compatMode)
  check(
    "claude-27's artifact is shadcn.io's Artifact (title, its card's line, named actions), its page in the Web Preview, in standards mode",
    h.title === "Hello" && /^html · \d+ lines$/.test(h.about ?? "") && ["Copy", "Close"].every((a) => h.actions.includes(a)) && shown === "Hello" && mode === "CSS1Compat",
    { ...h, shown, mode },
  )
  await hello.close()

  const p = await play({ thread, runs }, "Press page")
  const pressed = p.frames().find((f) => f !== p.mainFrame() && f.url() === "about:srcdoc")
  await pressed.locator("#b").waitFor({ state: "visible", timeout: 10000 }) // the page's body, on a cold start
  await pressed.locator("#b").click()
  await pressed.locator("#b").click()
  await p.locator('[data-slot="web-preview-console-trigger"]').click()
  await p.waitForTimeout(400)
  const logs = await p.locator('[data-slot="web-preview-console-logs"]').evaluate((el) => el.textContent)
  check("its Web Preview's console shows what the page logged, in order", /ready.*click.*click/.test(logs ?? ""), logs)
  // The page may post anything, and log anything: neither may break the console or the page's own console.
  const errors = []
  p.on("pageerror", (e) => errors.push(e.message))
  const own = await pressed.evaluate(() => {
    parent.postMessage({ source: "harness-ui-artifact", level: "log", message: {} }, "*")
    parent.postMessage({ source: "harness-ui-artifact", level: "shout", message: "x" }, "*")
    try {
      console.log(Object.create(null))
      console.log("after")
      return "ok"
    } catch (e) {
      return String(e)
    }
  })
  await p.waitForTimeout(400)
  const after = await p.locator('[data-slot="web-preview-console-logs"]').evaluate((el) => el.textContent)
  check(
    "a page's malformed post is ignored, and a value that can't be put in words doesn't break its console",
    own === "ok" && errors.length === 0 && /after$/.test(after ?? "") && !/shout/.test(after ?? ""),
    { own, errors, after },
  )
} finally {
  await browser.close()
  vite.kill()
  stub.close()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
