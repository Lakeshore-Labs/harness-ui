// In a real browser, the demo app (devGenerativeUI) talks to a stub of the bridge's routes whose run calls show_widget
// with a small widget (a paragraph and a button), so the page's frontend tool executes it: the widget loads in
// generative-frame's frame on Safe Content Frame (scf.auiusercontent.com, so this check needs the network), and
// draws: the "Generated widget" frame is taller than 0, the widget's text is inside it, and the tool result the page
// sends back carries render.status "rendered". Run with the page on http://localhost and on http://<name>.localhost,
// and with a page whose Content-Security-Policy names the frames it allows: the shim navigates its frame to a blob:
// URL of the widget's document (location.replace(blobUrl) in shim.html, unless unsafeDocumentWrite), and frame-src
// governs that navigation too, so such a page allows blob: beside https://*.scf.auiusercontent.com. Without blob:
// the frame stays at height 0 and render.status is "timeout".
// Usage: node packages/ui/scripts/widget-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5287
const STUB = 5387
const thread = "widget-thread"
const code = `<style>p{margin:0 0 8px}</style><p id="hello">Widget says hello</p><button id="b">Press</button>`
const args = JSON.stringify({ title: "Hello widget", widget_code: code })
const runs = [
  [
    { type: "RUN_STARTED", threadId: thread, runId: "r1" },
    { type: "TOOL_CALL_START", toolCallId: "w1", toolCallName: "show_widget" },
    { type: "TOOL_CALL_ARGS", toolCallId: "w1", delta: args },
    { type: "TOOL_CALL_END", toolCallId: "w1" },
    { type: "RUN_FINISHED", threadId: thread, runId: "r1", outcome: { type: "success" } },
  ],
  [
    { type: "RUN_STARTED", threadId: thread, runId: "r2" },
    { type: "TEXT_MESSAGE_START", messageId: "m2", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m2", delta: "Shown." },
    { type: "TEXT_MESSAGE_END", messageId: "m2" },
    { type: "RUN_FINISHED", threadId: thread, runId: "r2", outcome: { type: "success" } },
  ],
]
let served = 0
let bodies = []
const stub = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/^\/agent/, "")
  const json = (v, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(v)))
  if (req.method === "GET" && path === "/threads") return json([])
  if (req.method === "GET" && (path === "/options" || path === "/capabilities")) return json({}, 501)
  if (req.method === "POST" && path === "/threads") return json({ id: thread })
  if (path === `/threads/${thread}/state`) return res.writeHead(200, { "content-type": "text/event-stream" }), undefined
  if (req.method === "POST" && path === `/threads/${thread}/runs`) {
    let body = ""
    req.on("data", (d) => (body += d))
    req.on("end", () => {
      bodies.push(body)
      const run = runs[served++]
      if (!run) return json({ error: "no run" }, 409)
      res.writeHead(200, { "content-type": "text/event-stream" })
      for (const e of run) res.write(`data: ${JSON.stringify(e)}\n\n`)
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
// The tool result the page sent back for w1, from the second run's request.
const toolResult = () => {
  for (const b of bodies) {
    const m = JSON.parse(b || "{}").messages?.find((m) => m.role === "tool" && m.toolCallId === "w1")
    if (m) return typeof m.content === "string" ? JSON.parse(m.content) : m.content
  }
}
const play = async (host, csp) => {
  served = 0
  bodies = []
  const p = await browser.newPage({ viewport: { width: 1200, height: 860 } })
  const log = []
  p.on("console", (m) => (m.type() === "error" || m.type() === "warning") && log.push(`${m.type()}: ${m.text()}`))
  p.on("pageerror", (e) => log.push(`pageerror: ${e.message}`))
  p.on("requestfailed", (r) => log.push(`failed: ${r.url()} ${r.failure()?.errorText}`))
  const shims = []
  p.on("response", (r) => /generative-frame|auiusercontent/.test(r.url()) && shims.push(`${r.status()} ${r.url().replace(/\?.*/, "")}`))
  // The page with the policy as its response header (fetched from localhost: Node doesn't resolve *.localhost).
  if (csp)
    await p.route(`http://${host}:${PORT}/`, async (route) => {
      const r = await route.fetch({ url: `http://localhost:${PORT}/` })
      await route.fulfill({ response: r, headers: { ...r.headers(), "content-security-policy": csp } })
    })
  await p.goto("about:blank")
  await p.goto(`http://${host}:${PORT}/`)
  const composer = p.getByPlaceholder(/^Send a message/)
  await composer.fill("Show me a widget.")
  await composer.press("Enter")
  for (let i = 0; i < 200 && served < runs.length; i++) await p.waitForTimeout(150)
  await p.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"]'), null, { timeout: 20000 })
  const iframe = p.locator('iframe[title="Generated widget"]').first()
  await iframe.waitFor({ state: "attached", timeout: 10000 }).catch(() => {})
  await p.waitForTimeout(500)
  const box = await iframe.evaluate((f) => ({ height: f.getBoundingClientRect().height, src: f.src.replace(/\?.*/, "") })).catch((e) => ({ error: e.message }))
  const frame = p.frames().find((f) => /auiusercontent/.test(f.url()))
  const text = await frame?.evaluate(() => document.body?.innerText ?? "").catch((e) => `error: ${e.message}`)
  const render = toolResult()?.render
  await p.close()
  return { box, text, render, shims, log }
}
try {
  const csp = "frame-src 'self' https://*.scf.auiusercontent.com blob:"
  for (const [host, policy] of [["localhost"], ["widget.localhost"], ["widget.localhost", csp]]) {
    const got = await play(host, policy)
    check(
      `on http://${host}${policy ? ` with "${policy}"` : ""}, show_widget's widget draws: its frame is taller than 0, its text inside, render.status "rendered"`,
      got.box.height > 0 && /Widget says hello/.test(got.text ?? "") && got.render?.status === "rendered",
      got,
    )
  }
} finally {
  await browser.close()
  vite.kill()
  stub.close()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
