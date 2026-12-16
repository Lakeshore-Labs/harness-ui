// The docked orb's conversation in a real browser: the demo app (apps/web, served by Vite) as the orb (?layout=orb)
// talks to a stub of the bridge's routes. Its first run replays claude-23-live-output, held open while its command runs;
// then one ends on a page tool's call, which the page runs (as claude-18-app-tool's does); then codex-02-approve, whose
// text comes before the approval it pauses on. The conversation is resized from its corner away from
// the orb, whichever corner the orb is in; hidden, its button says what runs and that an approval waits; and the
// person's chats are listed and gone back to, from a conversation and from an empty orb.
// Usage: node packages/ui/scripts/orb-talk-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5312
const origin = `http://localhost:${PORT}`

const thread = "t-new"
const recording = (name) =>
  readFileSync(resolve(root, `internal/agui/testdata/${name}.jsonl`), "utf8").split("\n").filter(Boolean)
    .map((l) => JSON.parse(l)).map((e) => (e.threadId ? { ...e, threadId: thread } : e))
const live = recording("claude-23-live-output")
const ended = live.findIndex((e) => e.type === "TOOL_CALL_RESULT")
const approve = recording("codex-02-approve")
const asked = approve.slice(0, approve.findIndex((e) => e.type === "RUN_FINISHED") + 1)
// The command the approval is for, and as its line names it.
const asking = asked.at(-1).outcome.interrupts[0].message.split("\n")[0]
const command = "for i in 1 2 3 4 5; do echo line $i; sleep 1; done"

// A run that ends on a page tool's call, and the run its result starts.
const pageTool = [
  { type: "RUN_STARTED", threadId: thread, runId: "p1" },
  { type: "TOOL_CALL_START", toolCallId: "snap", toolCallName: "browser_snapshot", parentMessageId: "p1-m" },
  { type: "TOOL_CALL_ARGS", toolCallId: "snap", delta: "{}" },
  { type: "TOOL_CALL_END", toolCallId: "snap" },
  { type: "RUN_FINISHED", threadId: thread, runId: "p1", outcome: { type: "success", pendingToolCallIds: ["snap"] } },
]
const snapped = [
  { type: "RUN_STARTED", threadId: thread, runId: "p2" },
  { type: "TEXT_MESSAGE_START", messageId: "p2-m", role: "assistant" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: "p2-m", delta: "- It is a **contacts** page." },
  { type: "TEXT_MESSAGE_END", messageId: "p2-m" },
  { type: "RUN_FINISHED", threadId: thread, runId: "p2", outcome: { type: "success" } },
]
const history = [
  { id: "u1", role: "user", content: "Hi" },
  { id: "a1", role: "assistant", content: "Hello from before." },
]
let finish // ends the run held open
let runs = 0
const agent = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/^\/agent/, "")
  const json = (body, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))
  const send = (events) => events.forEach((e) => res.write(`data: ${JSON.stringify(e)}\n\n`))
  req.resume()
  if (req.method === "GET" && path === "/threads") return json([{ id: "t-old", title: "An older chat", running: false }, ...(runs ? [{ id: thread, title: "This chat", running: false }] : [])])
  if (req.method === "POST" && path === "/threads") return json({ id: thread })
  if (path === "/threads/t-old") return json({ messages: history, running: false })
  if (req.method === "POST" && path === `/threads/${thread}/runs`) {
    res.writeHead(200, { "content-type": "text/event-stream" })
    if (++runs === 1) {
      send(live.slice(0, ended))
      finish = () => (send(live.slice(ended)), res.end())
      return
    }
    if (runs === 2) {
      send(pageTool.slice(0, -1))
      finish = () => (send(pageTool.slice(-1)), res.end())
      return
    }
    if (runs === 3) return send(snapped), res.end()
    if (runs === 4) return send(asked), res.end()
    return send(approve.slice(asked.length, asked.length + 2)) // answered Yes, the command runs on in the next run
  }
  json({}, path === "/options" || path === "/capabilities" ? 501 : 404)
})
await new Promise((ok) => agent.listen(0, "127.0.0.1", ok))

const vite = spawn("./node_modules/.bin/vite", ["--port", String(PORT), "--strictPort"], { cwd: resolve(root, "apps/web"), stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, AGENT_URL: `http://127.0.0.1:${agent.address().port}` } })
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
const shot = async (page, name) => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}/orb-talk-${name}.png` }) // to look at
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(15_000)
  page.on("pageerror", (e) => console.log("page error:", e.message))
  // Its box once it is at rest: its rise and the orb's slide to a corner have ended.
  const box = async (sel) => {
    const read = () => page.locator(sel).evaluate((e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right), bottom: Math.round(r.bottom) } })
    for (let last = "", same = 0, i = 0; ; i++) {
      const now = await read()
      same = JSON.stringify(now) === last ? same + 1 : 0
      if (same === 4 || i === 60) return now
      last = JSON.stringify(now)
      await page.waitForTimeout(100)
    }
  }
  const drag = async (from, dx, dy) => {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x + dx, from.y + dy, { steps: 12 })
    await page.mouse.up()
  }
  const grip = async () => { const g = await box(".orb-talk-grip"); return { x: g.x + g.w / 2, y: g.y + g.h / 2 } }
  const ask = async (text) => { await page.locator(".orb-input").fill(text); await page.locator(".orb-input").press("Enter") }
  const near = (a, b) => Math.abs(a - b) <= 2

  await page.goto(`${origin}/?layout=orb`)
  const chats = page.getByRole("button", { name: "Chats", exact: true })
  await chats.click()
  await page.getByText("An older chat").waitFor()
  await shot(page, "chats")
  await page.getByText("An older chat").click()
  await page.locator(".orb-messages").getByText("Hello from before.").waitFor()
  await page.waitForTimeout(500)
  check("an empty orb lists the chats, and the one chosen shows whole, not as a caption", (await page.locator(".orb-caption").count()) === 0 && (await page.locator(".orb-chats").count()) === 0 && (await box(".orb-talk")).h > 60, null)

  await page.getByRole("button", { name: "New conversation" }).click()
  await ask("Print five lines")
  await page.locator(".orb-talk").getByText(`Running ${command}`).waitFor()
  const before = await box(".orb-talk")
  const orb = await box(".orb")
  await drag(await grip(), -200, -90)
  const sized = await box(".orb-talk")
  check("dragged from its corner away from the orb, it grows up and to the left, its other corner and the orb staying", near(sized.w, before.w + 200) && near(sized.h, before.h + 90) && near(sized.right, before.right) && near(sized.bottom, before.bottom) && near((await box(".orb")).x, orb.x), { before, sized })
  await shot(page, "sized")
  // The grip gone mid-drag (the conversation hidden from the keyboard): its drag ends with it.
  const held = await grip()
  await page.mouse.move(held.x, held.y)
  await page.mouse.down()
  await page.mouse.move(held.x - 10, held.y - 10)
  await page.getByRole("button", { name: "Hide the conversation" }).press("Enter")
  await page.mouse.up()
  await page.getByRole("button", { name: "Show conversation" }).click()
  const left = await box(".orb-talk")
  const again = await grip()
  await page.mouse.move(again.x, again.y)
  await page.mouse.move(again.x - 80, again.y - 80, { steps: 40 })
  const hovered = await box(".orb-talk")
  check("a drag its corner went away in is over: the pointer moved over it later resizes nothing", near(hovered.w, left.w) && near(hovered.h, left.h), { left, hovered })

  await page.getByRole("button", { name: "Hide the conversation" }).click()
  const status = page.locator(".orb-unfold")
  check("hidden, it takes no room and its button names the command that runs", (await box(".orb-talk")).h === 0 && (await status.innerText()).includes(`Running ${command}`), await status.innerText())
  await shot(page, "hidden-running")
  finish()
  await page.waitForFunction(() => document.querySelector(".orb-unfold, .orb-talk:not([data-collapsed])") && !document.querySelector(".orb-unfold-status"))
  check("the run ended, the button says nothing runs", (await page.locator(".orb-unfold-status").count()) === 0, null)
  if (await status.count()) await status.click()

  // The page's own tool: the agent's run ends on its call, the page runs it, and its result starts the next run.
  await ask("What page is this?")
  await page.locator(".orb-talk").getByText("What page is this?").waitFor()
  while (runs < 2) await page.waitForTimeout(50)
  await page.waitForTimeout(500)
  await page.getByRole("button", { name: "Hide the conversation" }).click()
  await status.waitFor()
  await page.evaluate(() => {
    window.said = []
    const note = () => window.said.push(document.querySelector(".orb-unfold")?.textContent)
    new MutationObserver(note).observe(document.querySelector(".orb-layer"), { subtree: true, childList: true, characterData: true, attributes: true })
  })
  finish()
  await page.locator(".orb-messages").getByText("contacts").waitFor({ state: "attached" })
  const said = await page.evaluate(() => [...new Set(window.said)])
  check("the agent using the page doesn't ask for the person", runs === 3 && said.length > 0 && !said.some((t) => t?.includes("Waiting")), said)
  if (await status.count()) await status.click()

  await ask("Make a repo")
  await page.locator(".orb-talk").getByText(asking).first().waitFor()
  await page.waitForTimeout(500)
  check("an approval shows in the conversation", (await page.locator(".orb-caption").count()) === 0 && (await page.locator(".orb-talk").getByRole("button", { name: "Yes, proceed", exact: true }).count()) === 1, null)
  check("and the orb asks for attention", (await page.locator(".eye.attention").count()) === 1, await page.locator(".eye").getAttribute("class"))
  await page.getByRole("button", { name: "Hide the conversation" }).click()
  await page.waitForTimeout(500)
  check("hidden, its button says it waits for the person", (await status.innerText()).includes("Waiting for you"), await status.innerText())
  await shot(page, "hidden-waiting")
  await status.click()
  await page.locator(".orb-talk").getByRole("button", { name: "Yes, proceed", exact: true }).click()
  await page.getByRole("button", { name: "Hide the conversation" }).click()
  await page.waitForTimeout(800)
  check("approved, the command runs on in the next run, and the button names it", (await status.innerText()).includes(`Running ${asking}`), await status.innerText())
  await status.click()

  const kept = await box(".orb-talk")
  check("shown again, it has the size it was left at", near(kept.w, left.w) && near(kept.h, left.h), kept)
  // The orb taken to the opposite corner: the conversation opens the other way, and so does its grip.
  const handle = await box(".orb-handle")
  await drag({ x: handle.x + handle.w / 2, y: handle.y + handle.h / 2 }, -1200, -750)
  const there = await box(".orb-talk")
  await drag(await grip(), 120, 80)
  const grown = await box(".orb-talk")
  check("in the top-left corner it grows down and to the right", (await page.locator(".orb-talk-grip").getAttribute("data-corner")) === "br" && near(grown.w, there.w + 120) && near(grown.h, there.h + 80) && near(grown.x, there.x) && near(grown.y, there.y), { there, grown })

  await page.locator(".orb-talk-grip").focus()
  await page.keyboard.press("ArrowRight")
  await page.keyboard.press("ArrowUp")
  const keyed = await box(".orb-talk")
  check("the arrow keys move the corner", near(keyed.w, grown.w + 16) && near(keyed.h, grown.h - 16), keyed)
  await drag(await grip(), 3000, 3000)
  const most = await box(".orb-talk")
  check("it never leaves the screen", most.right <= 1440 && most.bottom <= 900, most)
  await page.setViewportSize({ width: 700, height: 600 })
  const small = await box(".orb-talk")
  check("nor when the screen is made smaller", small.x >= 0 && small.y >= 0 && small.right <= 700 && small.bottom <= 600, small)
  await page.setViewportSize({ width: 1440, height: 900 })

  await chats.click()
  await page.getByText("An older chat").click()
  await page.locator(".orb-messages").getByText("Hello from before.").waitFor()
  const other = await box(".orb-talk")
  await page.reload()
  await page.getByRole("button", { name: "Show conversation" }).click() // the chat open before, its short answer a caption
  await page.locator(".orb-messages").getByText("Hello from before.").waitFor()
  const reloaded = await box(".orb-talk")
  check("the size is kept for another chat and after a reload", near(other.w, most.w) && near(reloaded.w, most.w) && near(reloaded.h, most.h), { other, reloaded })
  await page.locator(".orb-talk-grip").dblclick()
  const usual = await box(".orb-talk")
  check("a double-click on the corner goes back to the usual size", usual.w === 460 && usual.h < most.h, usual)
} finally {
  await browser.close()
  vite.kill()
  agent.closeAllConnections()
  agent.close()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
