// In a real browser, the demo app draws three turns of several steps, and the check measures where each visible line
// sits. A turn's steps are one Trace in shadcn.io's Chat demo (chat/code/demos/default.tsx:527-551): its lines a gap-2
// (8px) apart, the reply a gap-3 (12px) below them.
// - pi-06-mcp-app, the bridge's golden output: two calls, a thought, a call, a thought, the answer. A reasoning record
//   starts a new assistant message (GO_SPEC, "parentMessageId"), so the turn is several assistant messages, drawn as
//   one block: only its last message keeps room for its action bar.
// - turn-spacing/pi-desktop-run.jsonl, a live run of Pi (Gemini) asked what is on the desktop: a thought, then five
//   calls in one message with each call's activities (acp:tool, acp:terminal) between them, then the answer. The
//   activities draw nothing of their own; they used to split the calls into one Trace each, 28px apart.
// - turn-spacing/pi-desktop-reload.json, a thread of two runs as GET /threads/{id} gives it on reload: each run's calls
//   are a message, folded to one line, and the answer a third.
// The live run also checks the type on a wide page: the reply at the Prose's size (its @media rule was once dropped,
// setting every reply at 18px), the composer's message at the pickers' 14px (shadcn.io's Textarea, md:text-sm).
// Usage: node packages/ui/scripts/turn-spacing-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5293
const STUB = 5393
const MAX_GAP = 20 // px between one step's last line and the next step's first: a message's own gap between parts is 12
const STEP = 8 // px between two step lines: the Trace's gap-2
const REPLY = 12 // px between the steps and the reply: the message content's gap-3

const jsonl = (path) => readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
// What the stub answers: a run's events, or a thread's history for a page opened on it.
let current = { thread: "", events: [], history: undefined }

const stub = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/^\/agent/, "")
  const json = (v, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(v)))
  const { thread, events, history } = current
  if (req.method === "GET" && path === "/threads") return json(history ? [{ id: thread, title: "Desktop" }] : [])
  if (req.method === "GET" && (path === "/options" || path === "/capabilities")) return json({}, 501)
  if (req.method === "POST" && path === "/threads") return json({ id: thread })
  if (history && path === `/threads/${thread}`) return json(history)
  if (path === `/threads/${thread}/state`) return res.writeHead(200, { "content-type": "text/event-stream" }), undefined
  if (req.method === "POST" && path === `/threads/${thread}/runs`) {
    res.writeHead(200, { "content-type": "text/event-stream" })
    for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`)
    return res.end()
  }
  json({}, 404)
})
await new Promise((ok) => stub.listen(STUB, ok))

// Vite's own entry, not node_modules/.bin's wrapper: killing the wrapper leaves Vite holding the port.
const vite = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--port", String(PORT), "--strictPort"], {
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

// A turn's run: send a message, the stub answers with the events, wait for the run to end.
const run = async (events, prompt) => {
  current = { thread: events[0].threadId, events, history: undefined }
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto(`http://localhost:${PORT}/`)
  const composer = page.getByPlaceholder(/^Send a message/)
  await composer.fill(prompt)
  await composer.press("Enter")
  await settle(page)
  return page
}
// A thread's history: open the page on it.
const reload = async (history) => {
  current = { thread: history.id, events: [], history }
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto(`http://localhost:${PORT}/?thread=${history.id}`)
  await settle(page)
  return page
}
const settle = async (page) => {
  await page.locator('[data-slot="aui_assistant-message-root"]').first().waitFor({ timeout: 15000 })
  await page.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"]'), null, { timeout: 15000 })
  await page.waitForTimeout(500)
}

// The turn's visible lines, top to bottom: each step line (a call, a thought, a folded run of them, and the lines a
// folded run shows when opened) and the reply, with the distance from the line above. A call's own output, opened, is
// not a line of the turn.
const lines = (page) =>
  page.evaluate(() => {
    const out = []
    for (const message of document.querySelectorAll('[data-slot="aui_assistant-message-root"]')) {
      if (!message.getBoundingClientRect().height) continue
      for (const el of message.querySelectorAll('[data-slot="trace-line"], [data-slot="prose"]')) {
        const opened = el.closest('[data-slot="trace-collapsible-content"]')
        if (opened && !opened.parentElement?.closest('[data-slot="trace-collapsible"]')?.parentElement?.matches('[data-slot="aui_chain-of-thought"]')) continue
        const box = el.getBoundingClientRect()
        if (!box.height) continue
        out.push({ kind: el.dataset.slot === "prose" ? "reply" : "step", text: (el.textContent ?? "").slice(0, 32), top: Math.round(box.top), bottom: Math.round(box.bottom) })
      }
    }
    return out.map((l, i) => ({ ...l, gap: i ? l.top - out[i - 1].bottom : undefined }))
  })
// The distances between the turn's lines: step to step, and the last step to the reply.
const spacing = (ls) => ({
  steps: ls.slice(1).filter((l, i) => l.kind === "step" && ls[i].kind === "step").map((l) => l.gap),
  reply: ls.slice(1).filter((l, i) => l.kind === "reply" && ls[i].kind === "step").map((l) => l.gap),
})

try {
  {
    console.log("== pi-06-mcp-app")
    const page = await run(jsonl(resolve(root, "internal/agui/testdata/pi-06-mcp-app.jsonl")), "Use the get-time tool once to show me the server time")
    // The turn's assistant messages that draw something, top to bottom: where each one's content starts and ends, and
    // how much room its footer takes.
    const steps = await page.locator('[data-slot="aui_assistant-message-root"]').evaluateAll((els) =>
      els
        .map((el) => {
          const content = el.querySelector('[data-slot="aui_assistant-message-content"]')?.getBoundingClientRect()
          const footer = el.querySelector('[data-slot="aui_assistant-message-footer"]')?.getBoundingClientRect()
          return { text: (el.textContent ?? "").slice(0, 24), top: Math.round(content?.top ?? 0), bottom: Math.round(content?.bottom ?? 0), footer: Math.round(footer?.height ?? 0), shown: el.getBoundingClientRect().height > 0 }
        })
        .filter((s) => s.shown),
    )
    const gaps = steps.slice(1).map((s, i) => s.top - steps[i].bottom)
    check("the turn is several assistant messages (the recording's shape)", steps.length >= 2, steps)
    check(`its steps sit together: at most ${MAX_GAP}px between one and the next`, gaps.length > 0 && gaps.every((g) => g <= MAX_GAP), gaps)
    check("only the turn's last message keeps room for its action bar", steps.slice(0, -1).every((s) => s.footer === 0) && steps.at(-1)?.footer > 0, steps.map((s) => s.footer))
    await page.close()
  }
  {
    console.log("== turn-spacing/pi-desktop-run (live)")
    const page = await run(jsonl(resolve(here, "turn-spacing/pi-desktop-run.jsonl")), "what files are on my desktop?")
    const folded = await lines(page)
    check("the thought and the five calls are one run of steps, folded to one line once done, as on reload", folded.filter((l) => l.kind === "step").length === 1, folded)
    check(`the reply sits ${REPLY}px below the steps`, spacing(folded).reply.length === 1 && spacing(folded).reply.every((g) => g === REPLY), spacing(folded))
    // The message's text-sm (shadcn.io Message, _base/message:28) with Prose's 1.75 leading; Prose takes it as its size
    // (--typeset-size: 1em) at 48rem and wider. This page is 1280px wide.
    const type = await page.locator('[data-slot="prose"] p').first().evaluate((p) => [getComputedStyle(p).fontSize, getComputedStyle(p).lineHeight])
    check("the reply is the message's text-sm (shadcn.io Message) on a wide page: 14px, Prose's 1.75 lines", type[0] === "14px" && type[1] === "24.5px", type)
    const message = await page.getByPlaceholder(/^Send a message/).evaluate((t) => getComputedStyle(t).fontSize)
    check("the composer's message is the Textarea's size on a wide page: 14px", message === "14px", message)
    await page.locator('[data-slot="aui_chain-of-thought"] [data-slot="trace-collapsible-trigger"]').first().click()
    await page.waitForTimeout(400)
    const opened = await lines(page)
    const { steps } = spacing(opened)
    check(`opened, every step line sits ${STEP}px below the one above (the Trace's gap-2)`, steps.length >= 6 && steps.every((g) => g === STEP), opened)
    await page.close()
  }
  {
    console.log("== turn-spacing/pi-desktop-reload")
    const page = await reload(JSON.parse(readFileSync(resolve(here, "turn-spacing/pi-desktop-reload.json"), "utf8")))
    const ls = await lines(page)
    const { steps, reply } = spacing(ls)
    check(`a step line ending one message sits ${STEP}px above the one starting the next`, steps.length >= 1 && steps.every((g) => g === STEP), ls)
    check(`the reply sits ${REPLY}px below the steps`, reply.length === 1 && reply.every((g) => g === REPLY), ls)
    await page.close()
  }
} finally {
  await browser.close()
  vite.kill()
  stub.close()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
