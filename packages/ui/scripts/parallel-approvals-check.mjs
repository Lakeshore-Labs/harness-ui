// In a real browser, the demo app replays traffic/appbox-01-parallel-approvals (appbox's agent: Pi Durable 713c928 on
// claude-haiku-5-5, Manual mode, recorded through agui-tap): the model calls five MCP tools at once and ACP asks about
// each on its own. The first ask ends run 1; the four asked while it waited come with run 2, all at once, naming run 1's
// calls, which react-ag-ui binds no approval to (it binds only the calls of the run it streams). AG-UI resumes a run with
// one answer per open interrupt, together. Before, the four piled into one card with its answers disabled (it answered
// only a sole interrupt) and the turn waited forever. Now each shows on its own call, each is answerable, and the four
// answers go back in one resume, the agent's option picked on each.
// Usage: node packages/ui/scripts/parallel-approvals-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5281
const STUB = 5381

const rows = readFileSync(resolve(root, "traffic/appbox-01-parallel-approvals/agui.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const reqs = rows.filter((r) => r.dir === "req")
const frames = (id) => rows.filter((r) => r.id === id && r.dir === "res").map((r) => r.frame)
const created = reqs.find((q) => q.method === "POST" && q.path === "/threads").id
const thread = JSON.parse(frames(created).join("")).id
const runReqs = reqs.filter((q) => q.path === `/threads/${thread}/runs`)
const prompt = JSON.parse(runReqs[0].body).messages.at(-1).content
const runs = runReqs.map((q) => frames(q.id))
const events = (run) => run.map((f) => JSON.parse(f.slice(f.indexOf("data:") + 5)))
const interruptsOf = (run) => events(run).find((e) => e.type === "RUN_FINISHED")?.outcome?.interrupts ?? []
const batch = interruptsOf(runs[1]) // the four asked while run 1 waited

const sent = [] // each run request's resume, as the page sent it
const stub = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/^\/agent/, "")
  const json = (v, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(v)))
  if (req.method === "GET" && path === "/threads") return json([])
  if (req.method === "GET" && (path === "/options" || path === "/capabilities")) return json({}, 501)
  if (req.method === "POST" && path === "/threads") return json({ id: thread })
  if (path === `/threads/${thread}/state`) return res.writeHead(200, { "content-type": "text/event-stream" }), undefined
  if (req.method === "POST" && path === `/threads/${thread}/runs`) {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      sent.push(JSON.parse(body).resume ?? null)
      const run = runs[sent.length - 1]
      if (!run) return json({ error: "no run" }, 409)
      res.writeHead(200, { "content-type": "text/event-stream" })
      for (const f of run) res.write(`${f}\n\n`)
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
// The approval cards on the page: their titles, whether each answers, and whether each sits in the message (on its call)
// rather than under it.
const cards = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-slot="item"][role="group"]')].map((c) => ({
      title: document.getElementById(c.getAttribute("aria-labelledby"))?.textContent ?? "",
      answerable: [...c.querySelectorAll("button")].every((b) => !b.disabled),
      onCall: !!c.closest('[data-slot="aui_assistant-message-content"]'),
    })),
  )
try {
  check("the recording: run 1 asks once, run 2 opens four at once naming run 1's calls", interruptsOf(runs[0]).length === 1 && batch.length === 4, { first: interruptsOf(runs[0]).length, batch: batch.length })
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto(`http://localhost:${PORT}/`)
  const composer = page.getByPlaceholder(/^Send a message/)
  await composer.fill(prompt)
  await composer.press("Enter")
  await page.getByRole("button", { name: "Yes", exact: true }).first().waitFor({ timeout: 15000 })
  await page.getByRole("button", { name: "Yes", exact: true }).first().click()
  await page.waitForFunction((n) => document.querySelectorAll('[data-slot="item"][role="group"]').length >= n, batch.length, { timeout: 15000 }).catch(() => {})
  await page.waitForTimeout(300)
  const four = await cards(page)
  check("the four asked together each show on its own call, each answerable", four.length === 4 && four.every((c) => c.answerable && c.onCall), four)
  // The first with the agent's "always" option, the second No, the other two Yes: the denied call says so at once.
  await page.getByRole("button", { name: /^Yes, and don't ask again/ }).first().click()
  await page.getByRole("button", { name: "No", exact: true }).first().click()
  const deniedLine = await page.getByText(/^Denied/).first().waitFor({ timeout: 5000 }).then(() => true, () => false)
  check("an approval answered No shows its call as Denied while the others wait", deniedLine && sent.length === 2, { deniedLine, runs: sent.length })
  for (let i = 0; i < 2; i++) await page.getByRole("button", { name: "Yes", exact: true }).first().click()
  const until = Date.now() + 15000
  while (sent.length < 3 && Date.now() < until) await page.waitForTimeout(100) // the resume reaching the agent
  const resume = sent[2]
  const want = { [batch[0].id]: ["allow-with-updates", true], [batch[1].id]: ["reject", false], [batch[2].id]: ["allow-once", true], [batch[3].id]: ["allow-once", true] }
  check(
    "the four answers go back in one resume, each with the option picked on its own card",
    sent.length === 3 && resume?.length === 4 && resume.every((e) => e.status === "resolved" && want[e.interruptId]?.[0] === e.payload?.optionId && want[e.interruptId]?.[1] === e.payload?.approved),
    { runs: sent.length, resume },
  )
  const answer = events(runs[2]).filter((e) => e.type === "TEXT_MESSAGE_CONTENT").map((e) => e.delta).join("")
  const shown = await page.getByText(answer.slice(0, 30)).first().waitFor({ timeout: 10000 }).then(() => true, () => false)
  check("the turn runs to its end: the answer shows", answer.length > 0 && shown, answer.slice(0, 60))
} finally {
  await browser.close()
  vite.kill()
  stub.close()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
