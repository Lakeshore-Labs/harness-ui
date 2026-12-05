// In a real browser, the demo app replays traffic/claude-33-deny-terminal (Claude Code denied a
// command: its tool call ends failed, and its display terminal's exit has no code), and the
// command's Tool line says it didn't run, with no exit code: as Zed's terminal header, which takes
// the call's status, never an unknown code as 0 ("✓ exit 0").
// Usage: node packages/ui/scripts/terminal-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5298
const origin = `http://localhost:${PORT}`

// The recording, as the page saw it: each request's response frames, in order.
const rows = readFileSync(resolve(root, "traffic/claude-33-deny-terminal/agui.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const reqs = rows.filter((r) => r.dir === "req")
// A JSON response is its one frame; an event stream's frames are each one event, sent with SSE's
// blank line after it, as the other checks replay them.
const frames = (id) => rows.filter((r) => r.id === id && r.dir === "res").map((r) => r.frame)
const events = (id) => frames(id).map((f) => `${f}\n\n`).join("")
const created = reqs.find((q) => q.method === "POST" && q.path === "/threads").id
const thread = JSON.parse(frames(created).join("")).id
const runs = reqs.filter((q) => q.path === `/threads/${thread}/runs`).map((q) => events(q.id))
const state = events(reqs.find((q) => q.path === `/threads/${thread}/state`).id)
const prompt = JSON.parse(reqs.find((q) => q.path === `/threads/${thread}/runs`).body).messages.at(-1).content
// The thread as the bridge gives it back when it's reopened: the scenario's golden transcript.
const history = JSON.parse(readFileSync(resolve(root, "internal/agui/testdata/claude-33-deny-terminal.messages.json"), "utf8"))

const vite = spawn("./node_modules/.bin/vite", ["--port", String(PORT), "--strictPort"], { cwd: resolve(root, "apps/web"), stdio: ["ignore", "pipe", "pipe"] })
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
  let sent = 0
  let reopened = false
  await page.route(`${origin}/agent/**`, (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname.slice("/agent".length)
    const json = (body) => route.fulfill({ contentType: "application/json", body: JSON.stringify(body) })
    const sse = (body) => route.fulfill({ contentType: "text/event-stream", body })
    if (req.method() === "GET" && path === "/threads") return json(reopened ? [{ id: thread, running: false, updatedAt: 1 }] : [])
    if (req.method() === "POST" && path === "/threads") return json({ id: thread })
    if (req.method() === "POST" && path === `/threads/${thread}`) return json({ id: thread, messages: history, running: false, runId: null })
    if (path === `/threads/${thread}/state`) return sse(state)
    if (req.method() === "POST" && path === `/threads/${thread}/runs`) return sse(runs[sent++] ?? "")
    return route.fulfill({ status: 404, body: "" })
  })
  await page.goto("about:blank")
  await page.goto(`${origin}/`)
  const composer = page.getByPlaceholder(/^Send a message/)
  await composer.fill(prompt)
  // Sent with Enter, though the prompt has a path ("/tmp/..."): a "/" mid-message is not a command.
  await composer.press("Enter")
  const deny = page.getByRole("button", { name: /^(Deny|No)$/ }).first()
  await deny.waitFor({ timeout: 15000 })
  await deny.click()
  // The command's line (shadcn.io's Tool, tool.tsx): denied, or failed, in words; never as having run.
  const line = page.locator('[data-slot="trace-line"]').filter({ hasText: /^(Denied|Failed to run) / })
  await line.waitFor({ timeout: 15000 })
  await page.waitForTimeout(500) // the run's end
  const got = await line.evaluate((el) => ({ status: el.dataset.status, text: el.textContent }))
  check("the denied command's line says it didn't run", /^(Denied|Failed to run) /.test(got.text ?? ""), got.text)
  const shown = await page.locator('[data-slot="aui_thread-viewport"]').innerText()
  check("and nothing claims an exit code it doesn't have", !/exit 0/.test(shown) && !/^Ran /m.test(shown), shown.slice(0, 300))
  // A "/" that starts the message still lists the agent's commands.
  await composer.fill("/")
  const listed = await page.getByRole("option").first().waitFor({ timeout: 5000 }).then(() => true, () => false)
  check("a \"/\" at the start of the message lists the agent's commands", listed, listed)
  // Reopened, it reads as it ended live: a denied call takes its reported end once that comes, as Zed's does.
  reopened = true
  await page.goto(`${origin}/?thread=${thread}`)
  const again = page.locator('[data-slot="trace-line"]').filter({ hasText: /^(Denied|Failed to run|Ran) / })
  await again.first().waitFor({ timeout: 15000 })
  const back = await again.first().textContent()
  check("reopened, its line says the same as it did live", back === got.text, { live: got.text, reopened: back })
} finally {
  await browser.close()
  vite.kill()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
