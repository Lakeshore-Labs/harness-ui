// In a real browser, the demo app with no thread open: the thread and its composer's footer paint the theme's
// background, and a host that sets --thread-bg on an element around them (here the document's root) changes both,
// so a thread drawn on the host's own surface (glass, a card) does not cover it.
// Usage: node packages/ui/scripts/thread-surface-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5291
const STUB = 5391

const stub = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/^\/agent/, "")
  const json = (v, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(v)))
  if (req.method === "GET" && path === "/threads") return json([])
  json({}, path === "/options" || path === "/capabilities" ? 501 : 404)
})
await new Promise((ok) => stub.listen(STUB, ok))
const vite = spawn("./node_modules/.bin/vite", ["--port", String(PORT), "--strictPort"], {
  cwd: resolve(root, "apps/web"),
  env: { ...process.env, AGENT_URL: `http://localhost:${STUB}` },
  stdio: ["ignore", "pipe", "pipe"],
})
process.on("exit", () => vite.kill())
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
const surfaces = (page) =>
  page.evaluate(() => {
    const bg = (sel) => getComputedStyle(document.querySelector(sel)).backgroundColor
    return { thread: bg(".aui-thread-root"), footer: bg(".aui-thread-viewport-footer") }
  })
const clear = "rgba(0, 0, 0, 0)"
try {
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto(`http://localhost:${PORT}/`)
  await page.getByPlaceholder(/^Send a message/).waitFor({ timeout: 15000 })
  const own = await surfaces(page)
  check("by default the thread and its footer paint the theme's background", own.thread !== clear && own.footer === own.thread, own)
  await page.evaluate(() => document.documentElement.style.setProperty("--thread-bg", "transparent"))
  const hosts = await surfaces(page)
  check("with --thread-bg set by the host, both take it", hosts.thread === clear && hosts.footer === clear, hosts)
  // The composer's fill is translucent by default; over a transparent thread a host sets it, e.g. opaque.
  const composer = () => page.evaluate(() => getComputedStyle(document.querySelector('.aui-composer-root [data-slot="input-group"]')).backgroundColor)
  const before = await composer()
  await page.evaluate(() => document.documentElement.style.setProperty("--composer-bg", "rgb(1, 2, 3)"))
  await page.waitForTimeout(500) // the input group's colour transition
  const after = await composer()
  check("with --composer-bg set by the host, the composer takes it", before !== "rgb(1, 2, 3)" && after === "rgb(1, 2, 3)", { before, after })
} finally {
  await browser.close()
  vite.kill()
  stub.close()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
