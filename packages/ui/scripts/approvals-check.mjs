// In a real browser, the demo app replays traffic/pi-07-codemode-approvals (Pi Durable 0a6c55c on Gemini, Manual mode:
// one codemode call asks twice in a row under its own toolCallId, for two page tools): a stub server sends each run
// as recorded. Every approval must show and be answerable: a later one for a call
// whose earlier approval was answered has no card to show it (react-ag-ui's tool part keeps the answered one), so it
// shows on its own (StandaloneApproval). Before, the turn waited forever.
// At a modal's width (420px), the card's answers wrap rather than run off it: the agent's "allow always" is long ("Yes,
// and don't ask again for …"), and every answer stays inside the card and clickable. The composer's toolbar is one
// line, its options in the Agent Options menu (the narrow composer's compact arrangement).
// Usage: node packages/ui/scripts/approvals-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5297
const STUB = 5397

const rows = readFileSync(resolve(root, "traffic/pi-07-codemode-approvals/agui.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const reqs = rows.filter((r) => r.dir === "req")
const frames = (id) => rows.filter((r) => r.id === id && r.dir === "res").map((r) => r.frame)
const created = reqs.find((q) => q.method === "POST" && q.path === "/threads").id
const thread = JSON.parse(frames(created).join("")).id
const runReqs = reqs.filter((q) => q.path === `/threads/${thread}/runs`)
const prompt = JSON.parse(runReqs[0].body).messages.at(-1).content
const runs = runReqs.map((q) => frames(q.id))
const asked = runReqs.filter((q) => JSON.parse(q.body).resume?.length).length // the runs that answer an approval
const state = frames(reqs.find((q) => q.path === `/threads/${thread}/state`).id)

let served = 0
const stub = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/^\/agent/, "")
  const json = (v, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(v)))
  if (req.method === "GET" && path === "/threads") return json([])
  if (req.method === "GET" && (path === "/options" || path === "/capabilities")) return json({}, 501)
  if (req.method === "POST" && path === "/threads") return json({ id: thread })
  if (path === `/threads/${thread}/state`) return res.writeHead(200, { "content-type": "text/event-stream" }), state.forEach((f) => res.write(`${f}\n\n`))
  if (req.method === "POST" && path === `/threads/${thread}/runs`) {
    const run = runs[served++]
    if (!run) return json({ error: "no run" }, 409)
    res.writeHead(200, { "content-type": "text/event-stream" })
    for (const f of run) res.write(`${f}\n\n`)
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
try {
  const page = await browser.newPage({ viewport: { width: 420, height: 900 } })
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto(`http://localhost:${PORT}/`)
  const composer = page.getByPlaceholder(/^Send a message/)
  await composer.fill(prompt)
  await composer.press("Enter")
  let answered = 0
  for (; answered < asked; answered++) {
    const yes = page.getByRole("button", { name: /^(Yes|Approve)$/ }).first()
    if (!(await yes.waitFor({ timeout: 10000 }).then(() => true, () => false))) break
    if (answered === 0) {
      await page.waitForTimeout(300)
      const fit = await page.evaluate(() => {
        const card = [...document.querySelectorAll('[data-slot="item"][role="group"]')].find((c) => c.querySelector("button"))
        const box = card.getBoundingClientRect()
        return [...card.querySelectorAll("button")].map((b) => {
          const r = b.getBoundingClientRect()
          return { label: b.textContent, inside: r.left >= box.left && r.right <= box.right && r.right <= innerWidth }
        })
      })
      check("at a modal's width, every answer (a long always-label too) is inside the card", fit.length === 3 && fit.every((b) => b.inside) && fit.some((b) => b.label.length > 40), fit)
      // At a modal's width the composer is narrow, so its toolbar is the compact arrangement: one line of controls
      // (attach, the Agent Options menu holding every option and the context, voice, send), none clipped or over another,
      // and no inline picker.
      const laid = await page.evaluate(() => {
        const els = [...document.querySelectorAll(".aui-composer-action-wrapper button")].filter((e) => e.getBoundingClientRect().width > 0)
        const rects = els.map((e) => e.getBoundingClientRect())
        const centres = new Set(rects.map((r) => Math.round((r.top + r.bottom) / 2)))
        const overlap = rects.some((a, i) => rects.slice(i + 1).some((b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1))
        // Text clipped: an icon button (voice) has none to clip.
        const clipped = els.some((e) =>
          [e, ...e.querySelectorAll("span:not(.sr-only)")].some((b) => b.clientWidth > 0 && b.scrollWidth > b.clientWidth && [...b.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())),
        )
        return { names: els.map((e) => e.getAttribute("aria-label") ?? e.textContent.trim()), lines: centres.size, overlap, clipped }
      })
      check(
        "the composer's toolbar is one line: the options in the Agent Options menu, no inline picker, none clipped or over another",
        laid.lines === 1 && laid.names.includes("Agent Options") && !laid.names.some((n) => /^\w+: /.test(n)) && !laid.overlap && !laid.clipped,
        laid,
      )
      const bars = await page.locator('[data-slot="aui_assistant-message-footer"] button').count()
      check("while an approval waits, no message shows its action bar", bars === 0, bars)
    }
    await yes.click()
    await page.waitForTimeout(500) // the answer's run, and any run the page's tools start after it
  }
  check(`every approval shows and is answered (${asked}, in a row under one codemode call), and the turn runs to its end`, answered === asked && served === runs.length, { answered, asked, runsStarted: served })
} finally {
  await browser.close()
  vite.kill()
  stub.close()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
