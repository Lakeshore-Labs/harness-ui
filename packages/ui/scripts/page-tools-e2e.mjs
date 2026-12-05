// End-to-end check of the page tools against a live bridge and agent: drives the demo app
// (apps/web, ?layout=sidebar) in Chrome, records every run's request and SSE events, checks the case.
// The bridge and the demo's Vite server must already be running (see the usage below).
// Usage: node packages/ui/scripts/page-tools-e2e.mjs <case1|case2> <label> [origin] [outDir] [playwright-core dir]
//   (playwright-core: its install directory, or $PLAYWRIGHT_CORE; Chrome is launched with channel "chrome").
//   case1: parallel page tools in the default mode (Auto); case2: approvals in Manual mode, each answered Yes (up to 6);
//   case2-reject: the first approval is answered No, and the turn must end with no page tool run.
import { mkdirSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"

const [kind = "case1", label = kind, origin = "http://localhost:5298", out = "page-tools-e2e", pw = process.env.PLAYWRIGHT_CORE ?? "playwright-core"] = process.argv.slice(2)
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw) // a directory, or the package by name
mkdirSync(out, { recursive: true })

// The demo page's secret values (apps/web/src/App.tsx) and its other contact's address: never kept.
const SECRETS = [[/hunter2/g, "<PASSWORD>"], [/4242[\s-]?4242[\s-]?4242[\s-]?4242/g, "<CARD>"], [/ada@example\.com/g, "<OTHER_EMAIL>"], [/sk-ant-[\w-]+/g, "<TOKEN>"]]
const redact = (s) => SECRETS.reduce((t, [re, to]) => t.replace(re, to), s)

const PROMPTS = {
  case1: "On this page, add a new contact: Grace Hopper, grace@example.com, country Germany, subscribe to the newsletter, then save it. Fill all the fields at once in parallel, then save.",
  case2: "On this page, click the Newsletter checkbox.",
  "case2-reject": "On this page, click the Newsletter checkbox.",
}

// In the page, before its scripts: every POST to /agent/threads/<id>/runs is recorded, its body and
// each SSE event as it arrives (from a clone of the response, so a run that never ends still shows).
const RECORDER = () => {
  window.__runs = []
  const original = window.fetch
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    const m = method === "POST" && new URL(url, location.href).pathname.match(/\/agent\/threads\/([^/]+)\/runs$/)
    if (!m) return original(input, init)
    let body = init?.body
    if (body === undefined && input instanceof Request) body = await input.clone().text()
    const run = { thread: m[1], at: Date.now(), body: typeof body === "string" ? JSON.parse(body) : null, status: null, events: [], done: false, error: null }
    window.__runs.push(run)
    let res
    try {
      res = await original(input, init)
    } catch (e) {
      run.error = String(e)
      run.done = true
      throw e
    }
    run.status = res.status
    const reader = res.clone().body?.getReader()
    if (!reader) {
      run.done = true
      return res
    }
    ;(async () => {
      const dec = new TextDecoder()
      let buf = ""
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buf += dec.decode(value, { stream: true })
          let i
          while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
            const chunk = buf.slice(0, i)
            buf = buf.slice(i).replace(/^\r?\n\r?\n/, "")
            const data = chunk.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n")
            if (data) {
              try {
                run.events.push({ t: Date.now() - run.at, ...JSON.parse(data) })
              } catch {
                run.events.push({ t: Date.now() - run.at, raw: data })
              }
            }
          }
        }
      } catch (e) {
        run.error = String(e)
      }
      run.done = true
    })()
    return res
  }
}

// A run, summarised as the check reports it.
const summarise = (run, i) => {
  const tools = (run.body?.messages ?? []).filter((m) => m.role === "tool")
  return {
    run: i + 1,
    status: run.status,
    done: run.done,
    resume: run.body?.resume ?? undefined,
    toolMessages: tools.map((m) => ({ toolCallId: m.toolCallId, content: String(typeof m.content === "string" ? m.content : JSON.stringify(m.content)).slice(0, 80) })),
    toolCallStarts: run.events.filter((e) => e.type === "TOOL_CALL_START").map((e) => ({ id: e.toolCallId, name: e.toolCallName })),
    runFinished: run.events.filter((e) => e.type === "RUN_FINISHED").map((e) => ({ outcome: e.outcome ?? null, pendingToolCallIds: e.outcome?.pendingToolCallIds ?? e.pendingToolCallIds ?? null, interrupts: e.outcome?.interrupts ?? e.interrupts ?? null })),
    runErrors: run.events.filter((e) => e.type === "RUN_ERROR"),
    text: run.events.filter((e) => e.type === "TEXT_MESSAGE_CONTENT").map((e) => e.delta).join(""),
    sequence: run.events.map((e) => e.type),
  }
}

const browser = await chromium.launch({ channel: "chrome" })
const result = { case: kind, label, startedAt: new Date().toISOString(), checks: {}, notes: [] }
let page
const shot = async (name) => {
  const path = `${out}/${label}-${name}.png`
  await page.screenshot({ path }).catch(() => {})
  ;(result.screenshots ??= []).push(path)
}
const runs = () => page.evaluate(() => JSON.parse(JSON.stringify(window.__runs)))
try {
  page = await browser.newPage({ viewport: { width: 1400, height: 1000 } })
  page.on("pageerror", (e) => result.notes.push(`page error: ${e.message}`))
  await page.addInitScript(RECORDER)
  await page.goto(`${origin}/?layout=sidebar`)
  const input = page.getByRole("textbox", { name: "Message input" })
  await input.waitFor({ timeout: 30000 })
  await page.getByRole("button", { name: /^Mode/ }).waitFor({ timeout: 30000 })

  if (kind.startsWith("case2")) {
    await page.getByRole("button", { name: /^Mode/ }).click()
    await page.getByRole("menuitemradio", { name: "Manual" }).click()
    await page.getByRole("button", { name: /^Mode\s*Manual/ }).waitFor({ timeout: 15000 })
    result.mode = "Manual (the composer's Mode control: the ACP session config option of category \"mode\")"
  } else {
    result.mode = (await page.getByRole("button", { name: /^Mode/ }).textContent()).replace(/^Mode\s*/, "")
  }
  await shot("0-before")

  await input.fill(PROMPTS[kind])
  await page.getByRole("button", { name: "Send message" }).click()
  const t0 = Date.now()

  // Settled: every recorded run's stream has ended, the last one finished with nothing left
  // pending (no app tool call, no interrupt), and nothing new for 3 s.
  const settled = async () => {
    const rs = await runs()
    const last = rs.at(-1)
    if (!last || rs.some((r) => !r.done)) return false
    const fin = last.events.findLast((e) => e.type === "RUN_FINISHED")
    if (last.events.some((e) => e.type === "RUN_ERROR")) return true
    if (!fin || fin.outcome?.pendingToolCallIds?.length || fin.outcome?.interrupts?.length || fin.outcome?.type === "interrupt") return false
    await page.waitForTimeout(3000)
    return (await runs()).length === rs.length
  }

  if (kind === "case1") {
    let ended = false
    while (Date.now() - t0 < 300000) {
      if (await settled()) {
        ended = true
        break
      }
      await page.waitForTimeout(1000)
    }
    result.turnEnded = ended
    result.elapsedMs = Date.now() - t0
  } else {
    // Answer each approval card (Yes; No on the first for case2-reject) until the turn settles, at most 6 cards, 90 s without progress.
    // An approval is shadcn.io's Confirmation: an Item (role group) with Deny and Approve.
    const card = page.locator('[data-slot="item"][role="group"]')
    const reject = kind === "case2-reject"
    result.cards = []
    let idle = Date.now()
    while (result.cards.length < 6 && Date.now() - idle < 90000) {
      const name = reject ? "Deny" : "Approve"
      const open = card.filter({ has: page.getByRole("button", { name, exact: true }) }).first()
      const btn = open.getByRole("button", { name, exact: true })
      if (await btn.count()) {
        await page.waitForTimeout(500)
        await shot(`1-approval${result.cards.length ? result.cards.length + 1 : ""}`)
        result.cards.push({ text: redact((await open.innerText()).slice(0, 400)), label: await btn.innerText(), at: Date.now() - t0 })
        await btn.click()
        idle = Date.now()
        if (reject) break
        await page.waitForTimeout(1500)
        continue
      }
      if (await settled()) break
      await page.waitForTimeout(500)
    }
    result.card = { shown: result.cards.length > 0 }
    let ended = false
    const wait2 = Date.now()
    while (Date.now() - wait2 < 90000) {
      if (await settled()) {
        ended = true
        break
      }
      await page.waitForTimeout(1000)
    }
    result.turnEnded = ended
    result.elapsedMs = Date.now() - t0
    if (!ended) result.notes.push("turn did not end within 90 s after the approval (or after sending)")
  }
  await shot("2-after")

  // The thread, as the bridge reports it.
  const rs = await runs()
  const thread = rs[0]?.thread
  result.thread = thread
  if (thread) {
    const t = await page.evaluate(async (id) => (await fetch(`/agent/threads/${id}`)).json(), thread)
    result.threadRunning = t.running
  }
  result.newsletterChecked = await page.getByRole("checkbox", { name: "Newsletter" }).isChecked().catch(() => null)

  result.runs = rs.map(summarise)
  result.rawRuns = rs

  if (kind === "case1") {
    // The contacts list: Grace Hopper, opened to show her email and country.
    const grace = page.locator("main ul li", { hasText: "Grace Hopper" })
    let row = null
    if (await grace.count()) {
      await grace.first().locator("div").first().click()
      row = (await grace.first().innerText()).replace(/\s+/g, " ").trim()
    }
    await shot("3-contacts")
    result.contactRow = row
    // Every app tool call a run left pending is answered by a tool message in the next run, once.
    const pendingAnswered = []
    const twice = []
    rs.forEach((r, i) => {
      const counts = {}
      for (const m of (r.body?.messages ?? []).filter((m) => m.role === "tool")) counts[m.toolCallId] = (counts[m.toolCallId] ?? 0) + 1
      for (const [id, n] of Object.entries(counts)) if (n > 1) twice.push({ run: i + 1, id, n })
      const fin = r.events.findLast((e) => e.type === "RUN_FINISHED")
      const pend = fin?.outcome?.pendingToolCallIds ?? []
      if (!pend.length) return
      const next = rs[i + 1]
      const answered = new Set((next?.body?.messages ?? []).filter((m) => m.role === "tool").map((m) => m.toolCallId))
      pendingAnswered.push({ run: i + 1, pending: pend, missingInNext: pend.filter((id) => !answered.has(id)) })
    })
    const last = result.runs.at(-1)
    result.checks = {
      turnEndsWithReply: result.turnEnded && !!last?.text?.trim() && !last.runErrors.length,
      threadNotRunning: result.threadRunning === false,
      contactListed: !!row && /Grace Hopper/.test(row) && /\bDE\b/.test(row),
      everyPendingAnswered: pendingAnswered.every((p) => p.missingInNext.length === 0),
      noIdAnsweredTwice: twice.length === 0,
    }
    result.pendingAnswered = pendingAnswered
    result.answeredTwice = twice
    result.pass = Object.values(result.checks).every(Boolean)
  }
} catch (e) {
  result.error = String(e?.stack ?? e)
  if (page) await shot("error")
  if (page) result.rawRuns = await runs().catch(() => null)
} finally {
  await browser.close()
}

const json = redact(JSON.stringify(result, null, 2))
writeFileSync(`${out}/${label}.json`, json)
const brief = JSON.parse(json)
delete brief.rawRuns
console.log(JSON.stringify(brief, null, 2))
