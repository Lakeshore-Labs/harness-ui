// The spec guidance the model reads before render_spec (read_me's answer, generative-ui.tsx), in a real browser: Vite
// (from apps/web) serves the modules. It holds the vocabulary's components and none outside it: generative-frame's
// example is built of types the vocabulary doesn't have (Stack, Heading), which Gemini 3 Flash copied. Red with the
// example in (omitExample unset).
// Usage: node packages/ui/scripts/spec-prompt-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5307
const origin = `http://localhost:${PORT}`

const vite = spawn("./node_modules/.bin/vite", ["--port", String(PORT), "--strictPort"], { cwd: resolve(ui, "../../apps/web"), stdio: ["ignore", "pipe", "pipe"] })
process.on("exit", () => vite.kill())
await new Promise((ok, fail) => {
  vite.stdout.on("data", (d) => String(d).includes("ready in") && ok())
  vite.on("exit", (code) => fail(new Error(`vite exited (${code})`)))
})
const browser = await chromium.launch({ channel: "chrome" })
let failed = 0
try {
  const page = await browser.newPage()
  await page.route(`${origin}/check.html`, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>check</title>" }))
  await page.goto(`${origin}/check.html`)
  const guide = await page.evaluate(async (src) => {
    Object.assign(window, { $RefreshReg$: () => {}, $RefreshSig$: () => (type) => type, __vite_plugin_react_preamble_installed__: true })
    const { generativeUI } = await import(`/@fs${src}/components/generative-ui.tsx`)
    const answer = await generativeUI.read_me.execute({ modules: ["spec"] }, { toolCallId: "check", abortSignal: new AbortController().signal })
    return typeof answer === "string" ? answer : JSON.stringify(answer)
  }, resolve(ui, "src"))
  const checks = [
    ["the guidance lists the vocabulary's layout components (Box, Row, Col)", /\bBox\b/.test(guide) && /\bRow\b/.test(guide) && /\bCol\b/.test(guide)],
    ["it uses no Stack element (not in the vocabulary)", !guide.includes('"type":"Stack"')],
    ["it uses no Heading element (not in the vocabulary)", !guide.includes('"type":"Heading"')],
  ]
  for (const [name, ok] of checks) {
    if (!ok) failed++
    console.log(`${ok ? "PASS" : "FAIL"} ${name}`)
  }
  if (failed) console.log(`     guidance starts ${JSON.stringify(guide.slice(0, 200))}`)
} finally {
  await browser.close()
  vite.kill()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
