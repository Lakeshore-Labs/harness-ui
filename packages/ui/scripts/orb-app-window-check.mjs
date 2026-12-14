// The orb's MCP app window in a real browser: the demo app (apps/web, served by Vite) as the orb (?layout=orb) talks to
// a stub of the bridge's routes (page.route), whose first run replays what the bridge sends for traffic/claude-30-mcp-app
// (internal/agui/testdata/claude-30-mcp-app.jsonl): the get-time app's call on one message and the answer's text on the
// next, the app a view in the sandbox proxy page (sandbox-host.mjs). The app opens in the answer; expanded, it is in the
// orb's window on the page, its view pinned over the window's body and never reloaded; the window is dragged and sized;
// hidden, the conversation keeps it; put back, it is in the answer again. Outside the build.
// Usage: node packages/ui/scripts/orb-app-window-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { SANDBOX_URL, startSandbox } from "./sandbox-host.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5308
const origin = `http://localhost:${PORT}`

const events = readFileSync(resolve(root, "internal/agui/testdata/claude-30-mcp-app.jsonl"), "utf8").split("\n").filter(Boolean)
const thread = JSON.parse(events[0]).threadId
const recorded = events.map((e) => `data: ${e}\n\n`).join("")

// The view: it initializes as an app does and counts its clicks, so a reload (a count back at 0) shows.
const html = `<!doctype html><html><body style="margin:0;height:100vh;display:grid;place-items:center;font:16px sans-serif">
<button id=b onclick="window.clicks++;this.textContent='clicked '+window.clicks">click me</button><script>
window.clicks = 0
let next = 1
const post = (m) => parent.postMessage({ jsonrpc: "2.0", ...m }, "*")
addEventListener("message", (e) => { if (e.data?.jsonrpc === "2.0" && !e.data.method && e.data.id === 1) { window.initialized = true; post({ method: "ui/notifications/initialized" }) } })
post({ id: next++, method: "ui/initialize", params: { appInfo: { name: "clock", version: "0" }, appCapabilities: {}, protocolVersion: "2026-01-26" } })
</script></body></html>`

const sandbox = await startSandbox()
const vite = spawn("./node_modules/.bin/vite", ["--port", String(PORT), "--strictPort"], { cwd: resolve(root, "apps/web"), stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, VITE_SANDBOX_URL: SANDBOX_URL } })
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
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.on("pageerror", (e) => console.log("page error:", e.message))
  let runs = 0
  await page.route(`${origin}/agent/**`, (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname.slice("/agent".length)
    const json = (body) => route.fulfill({ contentType: "application/json", body: JSON.stringify(body) })
    if (req.method() === "GET" && path === "/threads") return json([])
    if (req.method() === "POST" && path === "/threads") return json({ id: thread })
    if (req.method() === "POST" && path === `/threads/${thread}/runs` && ++runs === 1) return route.fulfill({ contentType: "text/event-stream", body: recorded })
    if (req.method() === "POST" && path === `/threads/${thread}/mcp-apps`) {
      const { method, params } = req.postDataJSON()
      if (method === "tools/list") return json({ tools: [{ name: "get-time", title: "Get time", inputSchema: { type: "object" } }] })
      if (method === "mcp-apps/read-resource") return json({ uri: params.uri, mimeType: "text/html;profile=mcp-app", html })
    }
    return route.fulfill({ status: 404, body: "" })
  })
  await page.goto("about:blank")
  await page.goto(`${origin}/?layout=orb`)
  await page.locator(".orb-input").fill("What time is it?")
  await page.locator(".orb-input").press("Enter")

  let frame
  for (let i = 0; i < 400 && !frame; i++) {
    for (const f of page.frames()) if (await f.evaluate(() => Boolean(window.initialized)).catch(() => false)) frame = f
    if (!frame) await page.waitForTimeout(100)
  }
  if (!frame) throw new Error("the view never initialized")
  const frameEl = await frame.parentFrame().frameElement()
  const rect = (el) => el.evaluate((e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } })
  const near = (a, b) => Math.abs(a.x - b.x) <= 2 && Math.abs(a.y - b.y) <= 2 && Math.abs(a.w - b.w) <= 2 && Math.abs(a.h - b.h) <= 2
  const talk = page.locator(".orb-talk")
  const inAnswer = await rect(frameEl)
  const talkBox = await rect(talk)
  const inScroll = await frameEl.evaluate((e) => Boolean(e.closest(".orb-scroll")))
  check("an answer with an app opens the conversation (no caption), the app in its scroll area", (await page.locator(".orb-caption").count()) === 0 && talkBox.h > 100 && inScroll && inAnswer.w > 200 && inAnswer.x >= talkBox.x && inAnswer.x + inAnswer.w <= talkBox.x + talkBox.w + 1, { inAnswer, talkBox, inScroll })

  // The conversation follows its newest text; scrolled to the app (taller than the docked conversation), it is used there.
  await frameEl.evaluate((e) => e.scrollIntoView({ block: "center" }))
  await page.waitForTimeout(300)
  await frame.locator("#b").click()
  await talk.getByRole("button", { name: "Expand view" }).click()
  await page.waitForTimeout(800)
  const body = page.locator(".orb-window-body")
  const windowed = { frame: await rect(frameEl), body: await rect(body) }
  check("expanded, its view is in the orb's window, over its body", near(windowed.frame, windowed.body), windowed)
  check("the answer says where it is, with Show here", (await talk.getByText("Showing in another pane").count()) === 1 && (await talk.getByRole("button", { name: "Show here" }).count()) === 1, null)
  check("the view was not reloaded on the way", (await frame.evaluate(() => window.clicks)) === 1, await frame.evaluate(() => window.clicks))
  check("the window's one control has the focus", await page.locator(".orb-window-back").evaluate((e) => e === document.activeElement), null)

  const bar = await rect(page.locator(".orb-window-bar"))
  await page.mouse.move(bar.x + 60, bar.y + bar.h / 2)
  await page.mouse.down()
  await page.mouse.move(bar.x - 140, bar.y + 120, { steps: 12 })
  await page.mouse.up()
  await page.waitForTimeout(400)
  const dragged = { frame: await rect(frameEl), body: await rect(body) }
  check("dragged by its title bar, the window moves and its view with it", dragged.body.x < windowed.body.x - 150 && near(dragged.frame, dragged.body), dragged)

  const grip = await rect(page.locator(".orb-window-grip"))
  await page.mouse.move(grip.x + 8, grip.y + 8)
  await page.mouse.down()
  await page.mouse.move(grip.x + 108, grip.y + 68, { steps: 10 })
  await page.mouse.up()
  await page.waitForTimeout(400)
  const sized = { frame: await rect(frameEl), body: await rect(body) }
  check("sized from its corner, its view fills it", sized.body.w > dragged.body.w + 80 && sized.body.h > dragged.body.h + 40 && near(sized.frame, sized.body), sized)

  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/orb-app-window.png` }) // to look at
  await talk.getByRole("button", { name: "Hide the conversation" }).click()
  await page.waitForTimeout(500)
  const hidden = { frame: await rect(frameEl), body: await rect(body), talk: (await rect(talk)).h }
  check("the conversation hidden, the app stays in its window", hidden.talk === 0 && near(hidden.frame, hidden.body), hidden)
  await frame.locator("#b").click()
  check("and still answers", (await frame.evaluate(() => window.clicks)) === 2, await frame.evaluate(() => window.clicks))

  await page.locator(".orb-window-back").click()
  await page.waitForTimeout(800)
  await page.getByRole("button", { name: "Show conversation" }).click()
  await page.waitForTimeout(600)
  const back = { windows: await page.locator(".orb-window").count(), frame: await rect(frameEl), talk: await rect(talk), clicks: await frame.evaluate(() => window.clicks) }
  check("put back, the window goes and the app is in the answer again, not reloaded", back.windows === 0 && back.clicks === 2 && back.frame.w > 200 && back.frame.y >= back.talk.y, back)

  // On a phone-wide screen the window opens within it, and the keyboard sizes it from its grip.
  await page.setViewportSize({ width: 390, height: 800 })
  await page.waitForTimeout(500)
  await frameEl.evaluate((e) => e.scrollIntoView({ block: "center" }))
  await talk.getByRole("button", { name: "Expand view" }).click()
  await page.waitForTimeout(800)
  const narrow = await rect(page.locator(".orb-window"))
  check("on a narrow screen the window opens within it", narrow.x >= 0 && narrow.x + narrow.w <= 390 && narrow.w >= 300, narrow)
  await page.locator(".orb-window-grip").focus()
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("ArrowDown")
  await page.waitForTimeout(300)
  const taller = await rect(page.locator(".orb-window"))
  check("the arrow keys on its grip size it", taller.h === narrow.h + 48 && taller.x === narrow.x, { narrow, taller })
  for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight")
  await page.waitForTimeout(300)
  const wider = await rect(page.locator(".orb-window"))
  check("sized by key, it stops at the screen's edge", wider.x + wider.w <= 390 && wider.w >= narrow.w, { narrow, wider })
  // The screen made narrower than the window's least size while it is open, then reopened there.
  await page.setViewportSize({ width: 320, height: 640 })
  await page.waitForTimeout(500)
  const squeezed = await rect(page.locator(".orb-window"))
  check("the screen narrowed, the open window fits it again", squeezed.x >= 0 && squeezed.x + squeezed.w <= 320, squeezed)
  await page.locator(".orb-window-back").click()
  await page.waitForTimeout(500)
  check("put back, the focus is where it was", await talk.getByRole("button", { name: "Expand view" }).evaluate((e) => e === document.activeElement), null)
  await talk.getByRole("button", { name: "Expand view" }).click()
  await page.waitForTimeout(800)
  const tiny = await rect(page.locator(".orb-window"))
  check("on a screen narrower than its least size it opens within it", tiny.x >= 0 && tiny.x + tiny.w <= 320, tiny)
  // Opened on a large screen, then the screen made phone-small: it is placed afresh, within it.
  await page.locator(".orb-window-back").click()
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(500)
  await talk.getByRole("button", { name: "Expand view" }).click()
  await page.waitForTimeout(800)
  await page.setViewportSize({ width: 320, height: 640 })
  await page.waitForTimeout(500)
  const stranded = await rect(page.locator(".orb-window"))
  check("a large screen made phone-small, the open window is placed within it", stranded.x >= 0 && stranded.x + stranded.w <= 320 && stranded.w > 200, stranded)
} finally {
  await browser.close()
  vite.kill()
  sandbox.stop?.()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
