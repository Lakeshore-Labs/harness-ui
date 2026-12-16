// In a real browser, the demo app replays a shell call whose ACP title is the whole command, as Claude's adapter sends
// it (claude-agent-acp's bash reporter: title = input.command), in three shapes: a one-liner, a 300-character pipeline
// and a multi-line script (a heredoc). The streams are the bridge's golden output for traffic/claude-33-deny-terminal
// (asked, then answered; here allowed, its terminal printing "ok" and exiting 0, where the recording's was denied) and
// traffic/claude-37-subagent-approval (a subagent's call), with the recorded command swapped for each shape; reopened,
// claude-33's golden transcript (denied, so "Failed to run …"). No recording has a long or multi-line command yet.
// For each shape, at full width and at 360px, light and dark:
// - the approval shows the whole command, line breaks kept, as a code block (Zed's permission prompt for a terminal
//   call: the whole command, wrapped, above the agent's options), and every answer is inside the card and clickable;
// - the call's line is one line high, running and done, its first line standing for a multi-line command (Zed's
//   label_text: a title's first line and "…"), and nothing overflows: not the line, not the thread;
// - the open panel shows the whole command, line breaks kept, as a code block above what it printed (Zed's terminal
//   card: the command, then the output).
// SHOTS=dir saves a screenshot of each place.
// Usage: node packages/ui/scripts/shell-title-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { mkdirSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5291
const STUB = 5391
const SHOTS = process.env.SHOTS
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const SHAPES = {
  short: "ls -la",
  long:
    "find . -type f \\( -name '*.ts' -o -name '*.tsx' \\) -not -path './node_modules/*' -not -path './dist/*' -print0 | xargs -0 grep -l 'useAuiState' | xargs wc -l | sort -rn | head -20 | awk '{ total += $1; print $2 \": \" $1 } END { print \"total: \" total }' | tee /tmp/aui-usage.txt",
  multi: [
    "python3 - <<'EOF'",
    "import json, sys",
    "from pathlib import Path",
    "",
    "rows = [json.loads(l) for l in Path('traffic/claude-33-deny-terminal/acp.jsonl').read_text().splitlines() if l]",
    "calls = [r for r in rows if r.get('msg', {}).get('params', {}).get('update', {}).get('sessionUpdate') == 'tool_call']",
    "for c in calls:",
    "    print(c['msg']['params']['update'].get('title'))",
    "print(len(calls), 'calls', file=sys.stderr)",
    "EOF",
  ].join("\n"),
}

const golden = (name) => readFileSync(resolve(root, `internal/agui/testdata/${name}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
// Every string that is the recorded command, the command; the call's arguments (a JSON string) re-encoded with it.
const swap = (v, from, to) => {
  if (typeof v === "string") return v === from ? to : v
  if (Array.isArray(v)) return v.map((x) => swap(x, from, to))
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x, from, to)]))
  return v
}
const withCommand = (events, from, to) =>
  events.map((e) => {
    const out = swap(e, from, to)
    if (e.type === "TOOL_CALL_ARGS") out.delta = JSON.stringify({ ...JSON.parse(e.delta), command: to })
    return out
  })
// Split at each RUN_FINISHED: one run per POST.
const runsOf = (events) => {
  const runs = [[]]
  for (const e of events) {
    runs.at(-1).push(e)
    if (e.type === "RUN_FINISHED") runs.push([])
  }
  return runs.filter((r) => r.length)
}
// The agent's "always allow", as Claude words it ("Yes, and don't ask again for mkdir -p sub-check and touch
// sub-check/done.txt commands", claude-37): a long answer beside a long command.
const withAlways = (events, command) =>
  events.map((e) => {
    if (e.type !== "RUN_FINISHED" || e.outcome?.type !== "interrupt") return e
    const interrupts = e.outcome.interrupts.map((i) => {
      const options = i.metadata.acp.options
      if (options.some((o) => o.kind === "allow_always")) return i
      const always = { kind: "allow_always", name: `Yes, and don't ask again for ${command} commands`, optionId: "allow-always" }
      return { ...i, metadata: { ...i.metadata, acp: { ...i.metadata.acp, options: [options[0], always, ...options.slice(1)] } } }
    })
    return { ...e, outcome: { ...e.outcome, interrupts } }
  })
// claude-33's second run, allowed rather than denied: its terminal printed "ok" and exited 0, its call completed.
const allowed = (events) =>
  events.map((e) => {
    if (e.type === "ACTIVITY_SNAPSHOT" && e.activityType === "acp:terminal")
      return { ...e, content: { ...e.content, output: "ok\n", ...(e.content.terminal_exit && { terminal_exit: { ...e.content.terminal_exit, exit_code: 0 } }) } }
    if (e.type === "TOOL_CALL_RESULT") return { ...e, content: "completed", metadata: { acp: { ...e.metadata.acp, status: "completed" } } }
    return e
  })

const RM = "rm /tmp/harness-ui-deny-test.txt"
const MKDIR = "mkdir -p sub-check && touch sub-check/done.txt"
const scenario = (shape) => {
  const command = SHAPES[shape]
  const [ask, answer] = runsOf(withAlways(withCommand(golden("claude-33-deny-terminal"), RM, command), command))
  const sub = runsOf(withCommand(golden("claude-37-subagent-approval"), MKDIR, command))
  const history = swap(JSON.parse(readFileSync(resolve(root, "internal/agui/testdata/claude-33-deny-terminal.messages.json"), "utf8")), RM, command)
  for (const m of history) if (m.toolCalls) for (const c of m.toolCalls) c.function.arguments = JSON.stringify({ ...JSON.parse(c.function.arguments), command })
  return { command, main: [ask, allowed(answer)], sub, history, thread: ask[0].threadId, subThread: sub[0][0].threadId }
}

// The stub: the current case's runs, one per POST; a run holds just before its call's result until released.
let current
let served = 0
let reopened = false
let release = () => {}
const stub = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/^\/agent/, "")
  const json = (v, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(v)))
  const { thread, runs, history } = current
  if (req.method === "GET" && path === "/threads") return json(reopened ? [{ id: thread, running: false, updatedAt: 1 }] : [])
  if (req.method === "GET" && (path === "/options" || path === "/capabilities")) return json({}, 501)
  if (req.method === "POST" && path === "/threads") return json({ id: thread })
  if (req.method === "POST" && path === `/threads/${thread}`) return json({ id: thread, messages: history, running: false, runId: null })
  if (path === `/threads/${thread}/state`) return res.writeHead(200, { "content-type": "text/event-stream" }), undefined
  if (req.method === "POST" && path === `/threads/${thread}/runs`) {
    const run = runs[served++]
    if (!run) return json({ error: "no run" }, 409)
    res.writeHead(200, { "content-type": "text/event-stream" })
    const send = (es) => es.forEach((e) => res.write(`data: ${JSON.stringify(e)}\n\n`))
    const half = run.findIndex((e) => e.type === "TOOL_CALL_RESULT")
    if (half < 0 || !current.hold) return send(run), res.end()
    send(run.slice(0, half))
    new Promise((r) => (release = r)).then(() => (send(run.slice(half)), res.end()))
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
let passed = 0
const check = (name, ok, got) => {
  if (!ok) {
    failed++
    console.log(`FAIL ${name}\n     got ${JSON.stringify(got)}`)
  } else passed++
}

// Nothing drawn past the thread's sides: each element of its messages, its box, clipped by every scrolling or clipping box it's in,
// inside the thread's viewport; and neither the thread nor the page scrolls sideways.
const overflow = (page) =>
  page.evaluate(() => {
    const viewport = document.querySelector('[data-slot="aui_thread-viewport"]')
    const bounds = viewport.getBoundingClientRect()
    const out = []
    // The messages only: at 360px the composer's own row already runs past the side (its pickers), as on main.
    for (const el of viewport.querySelectorAll('[data-slot="aui_assistant-message-root"] *')) {
      const r = el.getBoundingClientRect()
      if (!r.width || !r.height) continue
      let left = r.left
      let right = r.right
      for (let a = el.parentElement; a && a !== viewport; a = a.parentElement) {
        const ox = getComputedStyle(a).overflowX
        if (ox !== "visible") {
          const ar = a.getBoundingClientRect()
          left = Math.max(left, ar.left)
          right = Math.min(right, ar.right)
        }
      }
      if (right > left && (right > bounds.right + 1 || left < bounds.left - 1))
        out.push(`${el.tagName.toLowerCase()}[${el.dataset.slot ?? el.className.toString().slice(0, 40)}] ${Math.round(left)}..${Math.round(right)}`)
    }
    // A wrapped code block (the command's, the output's) wraps rather than scrolling sideways.
    for (const pre of viewport.querySelectorAll('[data-slot="aui_assistant-message-root"] [data-slot="code-block-content"][data-wrap]'))
      if (pre.scrollWidth > pre.clientWidth + 1) out.push(`pre[code-block-content] scrolls sideways: ${pre.scrollWidth} > ${pre.clientWidth}`)
    const page = document.documentElement.scrollWidth > window.innerWidth + 1
    const thread = viewport.scrollWidth > viewport.clientWidth + 1
    return { out: out.slice(0, 5), page, thread, ok: !out.length && !page && !thread }
  })

// The approval: its card (shadcn.io's Confirmation, an Item role=group) and what's above it.
const approval = (page, within) =>
  page.evaluate(
    ({ within }) => {
      const scope = within ? document.querySelector(within) : document
      const card = [...scope.querySelectorAll('[role="group"][data-slot="item"]')].find((g) => [...g.querySelectorAll("button")].some((b) => /^Yes$/.test(b.textContent ?? "")))
      if (!card) return null
      const box = card.parentElement
      const r = card.getBoundingClientRect()
      const buttons = [...card.querySelectorAll("button")].map((b) => {
        b.scrollIntoView({ block: "nearest" })
        const br = b.getBoundingClientRect()
        const cr = card.getBoundingClientRect()
        const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2)
        return {
          label: (b.textContent ?? "").slice(0, 40),
          inside: br.left >= cr.left - 0.5 && br.right <= cr.right + 0.5 && br.top >= cr.top - 0.5 && br.bottom <= cr.bottom + 0.5,
          clickable: !!hit && b.contains(hit),
        }
      })
      const blocks = [...box.querySelectorAll('[data-slot="code-block-content"]')].map((c) => c.innerText.replace(/\n$/, ""))
      return { buttons, blocks, cardOverflow: card.scrollWidth > card.clientWidth + 1, height: Math.round(r.height) }
    },
    { within },
  )

// The call's line: its text, height against its title's line height, and whether it overflows; its open panel's code.
const row = (page, prefix, within) =>
  page.evaluate(
    ({ prefix, within }) => {
      const scope = within ? document.querySelector(within) : document
      const line = [...scope.querySelectorAll('[data-slot="trace-line"]')].find((l) => (l.textContent ?? "").startsWith(prefix))
      if (!line) return null
      const title = line.querySelector('[data-slot="trace-title"]')
      const trigger = line.closest('[data-slot="trace-collapsible-trigger"]')
      const panel = line.closest('[data-slot="trace-collapsible"]')?.querySelector(':scope > [data-slot="trace-collapsible-content"]')
      const lh = parseFloat(getComputedStyle(title).lineHeight)
      return {
        text: title.textContent,
        height: Math.round(line.getBoundingClientRect().height),
        oneLine: line.getBoundingClientRect().height <= lh + 2,
        overflows: line.scrollWidth > line.clientWidth + 1 || (!!trigger && trigger.scrollWidth > trigger.clientWidth + 1),
        open: !!panel && !!panel.offsetParent,
        blocks: panel && panel.offsetParent ? [...panel.querySelectorAll('[data-slot="code-block-content"]')].map((c) => c.innerText.replace(/\n$/, "")) : [],
        status: line.dataset.status ?? null,
      }
    },
    { prefix, within },
  )
const openRow = async (page, prefix, within) => {
  const line = page.locator(`${within ?? ""} [data-slot="trace-line"]`.trim()).filter({ hasText: new RegExp(`^${prefix}`) }).first()
  const trigger = line.locator('xpath=ancestor::*[@data-slot="trace-collapsible-trigger"][1]')
  if ((await trigger.count()) && (await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click()
  await page.waitForTimeout(350)
}

const firstLine = (command) => command.split("\n")[0]
// What the line says for a command: its first line, and "…" when it has more (Zed's label_text).
const shown = (command) => (command.includes("\n") ? `${firstLine(command)}…` : command)

try {
  for (const theme of ["light", "dark"])
    for (const width of [1280, 360])
      for (const shape of Object.keys(SHAPES)) {
        const tag = `${shape}-${theme}-${width}`
        const s = scenario(shape)
        const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: theme })
        page.on("pageerror", (e) => console.log("page error:", e.message))
        const shot = async (place) => SHOTS && (await page.waitForTimeout(250), await page.screenshot({ path: `${SHOTS}/${place}-${tag}.png` }))
        const setTheme = () => page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark")
        try {
          // The thread: asked, allowed, running (held before its result), done.
          current = { thread: s.thread, runs: s.main, history: s.history, hold: true }
          served = 0
          reopened = false
          await page.goto("about:blank")
          await page.goto(`http://localhost:${PORT}/`)
          await setTheme()
          const composer = page.getByPlaceholder(/^Send a message/)
          await composer.fill("Run the command.")
          await composer.press("Enter")
          await page.getByRole("button", { name: /^Yes$/ }).first().waitFor({ timeout: 15000 })
          await page.waitForTimeout(400)
          await shot("approval")
          const asked = await approval(page)
          check(`[${tag}] the approval shows the whole command, line breaks kept, as a code block`, asked?.blocks.includes(s.command), asked?.blocks)
          check(`[${tag}] every answer is inside the card and clickable`, asked && asked.buttons.length >= 2 && asked.buttons.every((b) => b.inside && b.clickable) && !asked.cardOverflow, asked?.buttons)
          const askedOverflow = await overflow(page)
          check(`[${tag}] while asking, nothing is drawn past the thread`, askedOverflow.ok, askedOverflow)
          await page.getByRole("button", { name: /^Yes$/ }).first().click()

          await page.locator('[data-slot="trace-line"][data-status="running"]').filter({ hasText: /^Running / }).first().waitFor({ timeout: 15000 })
          await page.waitForTimeout(400)
          await shot("running")
          const live = await row(page, "Running ")
          check(`[${tag}] running, the line is one line and says the command's first line`, live?.oneLine && live.text === `Running ${shown(s.command)}` && !live.overflows, live && { text: live.text, height: live.height, overflows: live.overflows })
          check(`[${tag}] running, it is folded`, live?.open === false, live?.open)
          await openRow(page, "Running ")
          const liveOpen = await row(page, "Running ")
          check(`[${tag}] running, opened, its panel shows the whole command, line breaks kept`, liveOpen?.open && liveOpen.blocks.includes(s.command), liveOpen?.blocks)
          const liveOverflow = await overflow(page)
          check(`[${tag}] running, opened, nothing is drawn past the thread`, liveOverflow.ok, liveOverflow)
          await page.locator('[data-slot="trace-line"]').filter({ hasText: /^Running / }).first().click() // folded again, as its end is checked

          release()
          await page.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"]'), null, { timeout: 15000 })
          await page.waitForTimeout(400)
          await shot("done")
          const done = await row(page, "Ran ")
          check(`[${tag}] done, the line is one line and says the command's first line, folded`, done?.oneLine && done.text === `Ran ${shown(s.command)}` && !done.overflows && !done.open, done && { text: done.text, height: done.height, overflows: done.overflows, open: done.open })
          await openRow(page, "Ran ")
          await shot("done-open")
          const opened = await row(page, "Ran ")
          check(`[${tag}] opened, the panel shows the whole command, line breaks kept, above what it printed`, opened?.open && opened.blocks[0] === s.command && opened.blocks.some((b) => b === "ok"), opened?.blocks)
          const openOverflow = await overflow(page)
          check(`[${tag}] opened, nothing is drawn past the thread`, openOverflow.ok, openOverflow)

          // Reopened: claude-33's transcript, denied, so its line says it failed.
          reopened = true
          await page.goto(`http://localhost:${PORT}/?thread=${s.thread}`)
          await setTheme()
          await page.locator('[data-slot="trace-line"]').filter({ hasText: /^Failed to run / }).first().waitFor({ timeout: 15000 })
          await page.waitForTimeout(400)
          await shot("reopened")
          const back = await row(page, "Failed to run ")
          check(`[${tag}] reopened, the failed line is one line and says the command's first line`, back?.oneLine && back.text === `Failed to run ${shown(s.command)}` && !back.overflows, back && { text: back.text, height: back.height })
          await openRow(page, "Failed to run ")
          const backOpen = await row(page, "Failed to run ")
          check(`[${tag}] reopened and opened, the panel shows the whole command`, backOpen?.blocks.includes(s.command), backOpen?.blocks)
          const backOverflow = await overflow(page)
          check(`[${tag}] reopened, nothing is drawn past the thread`, backOverflow.ok, backOverflow)

          // A subagent's call (claude-37): its approval and its line inside the subagent's card.
          current = { thread: s.subThread, runs: s.sub, history: [], hold: false }
          served = 0
          reopened = false
          await page.goto("about:blank")
          await page.goto(`http://localhost:${PORT}/`)
          await setTheme()
          await page.getByPlaceholder(/^Send a message/).fill("Use a subagent to run the command.")
          await page.getByPlaceholder(/^Send a message/).press("Enter")
          const subYes = page.locator('[data-slot="subagent"]').getByRole("button", { name: /^Yes$/ })
          await subYes.waitFor({ timeout: 15000 })
          await page.waitForTimeout(400)
          await shot("subagent-approval")
          const subAsked = await approval(page, '[data-slot="subagent"]')
          check(`[${tag}] a subagent's approval shows the whole command, its answers inside the card`, subAsked?.blocks.includes(s.command) && subAsked.buttons.every((b) => b.inside && b.clickable), subAsked)
          const subOverflow = await overflow(page)
          check(`[${tag}] a subagent's approval draws nothing past the thread`, subOverflow.ok, subOverflow)
          await subYes.click()
          await page.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"]'), null, { timeout: 15000 })
          await page.waitForTimeout(400)
          // Its card folds once it ends; open it, then the command's line in it.
          const card = page.locator('[data-slot="subagent"] [data-slot="trace-collapsible-trigger"]').first()
          if ((await card.getAttribute("aria-expanded")) !== "true") await card.click()
          await page.waitForTimeout(350)
          await shot("subagent-done")
          const subDone = await row(page, "Ran ", '[data-slot="subagent"] [data-slot="trace-collapsible-content"]')
          check(`[${tag}] in a subagent's card, the line is one line and says the command's first line`, subDone?.oneLine && subDone.text === `Ran ${shown(s.command)}` && !subDone.overflows, subDone && { text: subDone.text, height: subDone.height })
          const subDoneOverflow = await overflow(page)
          check(`[${tag}] in a subagent's card, nothing is drawn past the thread`, subDoneOverflow.ok, subDoneOverflow)
        } catch (e) {
          failed++
          console.log(`FAIL [${tag}] ${e.message.split("\n")[0]}`)
          await shot("error")
        } finally {
          release()
          await page.close()
        }
      }
} finally {
  await browser.close()
  vite.kill()
  stub.close()
}
console.log(failed ? `${failed} failed, ${passed} passed` : `all ${passed} passed`)
process.exit(failed ? 1 : 0)
