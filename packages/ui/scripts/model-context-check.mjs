// Checks MCP Apps' ui/update-model-context in a real browser: the demo app (apps/web, served by
// Vite) talks to a stub of the bridge's routes (page.route). The thread's first run replays
// traffic/claude-30-mcp-app, whose answer shows the get-time app; its resource is an app that reports
// its view when told. Each later run's request body is what react-ag-ui sends. An interrupt and
// its resume run are the bridge's own events for scripted-url-elicitation (its golden file): a turn
// whose first event is a URL elicitation, then the answer once it is declined. The app loads in the
// sandbox proxy page the harness-ui command serves at sandbox.<its host> (sandbox-host.mjs), in its
// own AppBridge (mcp-apps.tsx). Outside the build.
// Usage: node packages/ui/scripts/model-context-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { SANDBOX_URL, startSandbox } from "./sandbox-host.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core" // its install directory
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw) // a directory, or the package by name
const PORT = 5296
const origin = `http://localhost:${PORT}`

// The recorded run: the browser's response frames, in order (SSE events).
const rows = readFileSync(resolve(root, "traffic/claude-30-mcp-app/agui.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const runId = rows.find((r) => r.dir === "req" && r.path.endsWith("/runs")).id
// The thread the page created (POST /threads answers its id), not any response before the run.
const created = rows.find((r) => r.dir === "req" && r.method === "POST" && r.path === "/threads").id
const thread = JSON.parse(rows.find((r) => r.dir === "res" && r.id === created).frame).id
const recorded = rows.filter((r) => r.id === runId && r.dir === "res").map((r) => `${r.frame}\n\n`).join("")
const app = JSON.parse(recorded.match(/"activityType":"mcp-apps","content":(\{.*?\}),"replace"/)[1]) // its resourceUri, serverId
// The call the app shows on, by the name the agent gave it (its own row shows that name).
const appCall = recorded.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6))).find((e) => e.type === "TOOL_CALL_START" && e.toolCallId === app.toolCallId).toolCallName
// The elicitation: its first run (only the interrupt), then the resume run's events, on this thread.
const golden = readFileSync(resolve(root, "internal/agui/testdata/scripted-url-elicitation.jsonl"), "utf8").split("\n").filter(Boolean)
const resumed = golden.findIndex((l) => JSON.parse(l).type === "RUN_STARTED" && JSON.parse(l).runId === "r2")
const elicitation = (lines) => lines.map((l) => `data: ${l.replaceAll('"threadId":"sess-url-1"', `"threadId":"${thread}"`)}\n\n`).join("")
const scripted = { "List my GitHub repositories.": elicitation(golden.slice(0, resumed)) }
// A later run: its answer, and the end.
const answer = (n) =>
  [
    { type: "RUN_STARTED", threadId: thread, runId: `run-${n}` },
    { type: "TEXT_MESSAGE_START", messageId: `run-${n}-1`, role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: `run-${n}-1`, delta: "OK." },
    { type: "TEXT_MESSAGE_END", messageId: `run-${n}-1` },
    { type: "RUN_FINISHED", threadId: thread, runId: `run-${n}`, outcome: { type: "success" } },
  ]
    .map((e) => `data: ${JSON.stringify(e)}\n\n`)
    .join("")

// The app: it keeps its ui/initialize result, and sends ui/update-model-context when told
// (window.report), as the MCP Apps spec's View does.
const html = `<!doctype html><html><body><p>app</p>
<button id="full" onclick="window.pressed = window.mode('fullscreen')">full</button>
<button id="inline" onclick="window.pressed = window.mode('inline')">inline</button>
<button id="say" onclick="window.pressed = window.message('from the app')">say</button>
<script>
let next = 1
const pending = new Map()
const request = (method, params) => new Promise((done) => { const id = next++; pending.set(id, done); parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*") })
window.contexts = [] // each ui/notifications/host-context-changed
addEventListener("message", (e) => { const m = e.data; if (m && m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) } else if (m && m.method === "ui/notifications/host-context-changed") window.contexts.push(m.params); else if (m && m.unpressed) unpressed() })
window.report = (params) => request("ui/update-model-context", params)
window.mode = (mode) => request("ui/request-display-mode", { mode })
window.link = (url) => request("ui/open-link", { url })
window.size = (height) => parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height } }, "*")
window.message = (text) => request("ui/message", { role: "user", content: [{ type: "text", text }] })
// The guarded requests, sent on the host's word: no press in the view.
const unpressed = async () => (window.unpressed = await Promise.all([window.mode("fullscreen"), window.message("not pressed"), window.link("https://example.com/")]))
request("ui/initialize", { appInfo: { name: "check", version: "0" }, appCapabilities: {}, protocolVersion: "2026-01-26" }).then((r) => {
  window.initialized = r
  parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, "*")
})
</script></body></html>`

const sandbox = await startSandbox()
const vite = spawn("./node_modules/.bin/vite", ["--port", String(PORT), "--strictPort"], { cwd: resolve(root, "apps/web"), stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, VITE_SANDBOX_URL: SANDBOX_URL } })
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
  const runs = [] // each run's request body
  let broken = true // the app's resource fetches fail until Retry
  let reads = 0 // and succeed after it
  await page.route(`${origin}/agent/**`, (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname.slice("/agent".length)
    const json = (body) => route.fulfill({ contentType: "application/json", body: JSON.stringify(body) })
    const sse = (body) => route.fulfill({ contentType: "text/event-stream", body })
    if (req.method() === "GET" && path === "/threads") return json([])
    if (req.method() === "POST" && path === "/threads") return json({ id: thread })
    if (req.method() === "POST" && path === `/threads/${thread}/runs`) {
      const body = req.postDataJSON()
      runs.push(body)
      if (body.resume) return sse(elicitation(golden.slice(resumed)))
      return sse(runs.length === 1 ? recorded : (scripted[body.messages.at(-1)?.content] ?? answer(runs.length)))
    }
    if (req.method() === "POST" && path === `/threads/${thread}/mcp-apps`) {
      const { method, params } = req.postDataJSON()
      if (method === "tools/list") return json({ tools: [{ name: "get-time", title: "Get time", inputSchema: { type: "object" } }] })
      if (method === "mcp-apps/read-resource" && broken) return route.fulfill({ status: 500, body: "boom" })
      if (method === "mcp-apps/read-resource") reads++
      if (method === "mcp-apps/read-resource") return json({ uri: params.uri, mimeType: "text/html;profile=mcp-app", html, meta: null }) // as server/mcpapps.go sends no _meta.ui
    }
    return route.fulfill({ status: 404, body: "" })
  })
  // The page with a hardened host's referrer policy, no-referrer (as a meta, before its scripts): the
  // app's frame still sends the page's origin, which the sandbox checks, so the app still runs.
  await page.addInitScript(() =>
    document.addEventListener("DOMContentLoaded", () =>
      document.head.prepend(Object.assign(document.createElement("meta"), { name: "referrer", content: "no-referrer" }))
    )
  )
  await page.goto("about:blank")
  await page.goto(`${origin}/`)

  const composer = page.getByRole("textbox").first()
  // The run an action starts, once its answer is in.
  const run = async (act) => {
    const n = runs.length
    await act()
    await page.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"], [aria-label="Stop"]'), null, { timeout: 15000 }).catch(() => {})
    for (let i = 0; i < 150 && runs.length === n; i++) await page.waitForTimeout(100)
    await page.waitForTimeout(500) // the run's answer
    return runs[n]
  }
  const send = (text) => run(async () => (await composer.fill(text), await composer.press("Enter")))
  // The entries of a run that came from an MCP app: the pre-existing ones (page, instructions) left out.
  const fromApps = (body) => (body?.context ?? []).filter((c) => c.description.includes(app.serverId) && c.description.includes("get-time"))

  await send("What time is it on the server?")
  const failedText = await page.getByText("Error loading MCP App").textContent({ timeout: 5000 }).catch(() => null)
  const retry = page.getByRole("button", { name: "Retry" })
  check("a failed resource fetch shows its error and a Retry", /Error loading MCP App: .*500/.test(failedText ?? "") && (await retry.isVisible()), failedText)
  const fallback = page.getByText("Couldn’t load this widget, so its result is shown as text.")
  check("and the call's own row instead, with Claude's footnote", (await fallback.isVisible()) && (await fallback.evaluate((el) => el.previousElementSibling?.textContent ?? "")).includes(appCall), await fallback.evaluate((el) => el.previousElementSibling?.textContent).catch(() => null))
  broken = false
  await retry.click().catch(() => {})
  let frame
  for (let i = 0; i < 100 && !frame; i++) {
    for (const f of page.frames()) if (await f.evaluate(() => Boolean(window.initialized)).catch(() => false)) frame = f
    if (!frame) await page.waitForTimeout(100)
  }
  if (!frame) throw new Error("the app never initialized")
  check("Retry builds the view again", reads > 0, reads)
  const proxy = frame.parentFrame()?.url() ?? ""
  // The sandbox as the page gives it (mcpAppsSandboxUrl): the library picks no origin of its own.
  const own = new URL(SANDBOX_URL).origin
  check("the app runs in the sandbox proxy page, on the sandbox origin the page gives", proxy.startsWith(SANDBOX_URL) && (await frame.evaluate(() => origin)) === own, { proxy, own })
  const init = await frame.evaluate(() => window.initialized)
  check("ui/initialize advertises updateModelContext", Boolean(init.result?.hostCapabilities?.updateModelContext), init.result?.hostCapabilities ?? init.error)

  const context = init.result?.hostContext
  check("ui/initialize gives the host context: inline, its modes, size, theme, locale, time zone, toolInfo (no id: the tools/call's is the agent's)", context?.displayMode === "inline" && context.theme && context.locale && context.timeZone && context.availableDisplayModes?.includes("fullscreen") && context.containerDimensions?.maxHeight === 5000 && context.toolInfo?.tool?.name === "get-time" && !("id" in context.toolInfo), context)
  // The host context's changes since a point: displayMode and the new size may come as two.
  const since = async (n) => Object.assign({}, ...(await frame.evaluate(() => window.contexts)).slice(n))
  // The host's styles: VS Code's names, this UI's tokens resolved, Claude's system font; again on a
  // theme change, for the new theme.
  const token = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--background").trim())
  const styles = context?.styles?.variables ?? {}
  const light = await token()
  check(
    "ui/initialize gives the host's styles: VS Code's names, this UI's resolved tokens, Claude's system font",
    styles["--color-background-primary"] === light && styles["--color-text-primary"] && styles["--color-border-primary"] && styles["--font-sans"]?.startsWith("ui-sans-serif, system-ui") && Object.values(styles).every((v) => !v.includes("var(")),
    styles
  )
  const themeFrom = await frame.evaluate(() => window.contexts.length)
  await page.evaluate(() => document.documentElement.classList.toggle("dark"))
  await page.waitForTimeout(500)
  const dark = await token()
  const rethemed = await since(themeFrom)
  check("a theme change sends them again, for the new theme", dark !== light && rethemed.theme === "dark" && rethemed.styles?.variables?.["--color-background-primary"] === dark, { dark, sent: rethemed.styles?.variables?.["--color-background-primary"] })
  await page.evaluate(() => document.documentElement.classList.toggle("dark"))

  // A press in the view: its button, clicked; the request it sent, answered.
  // A press as a person makes it: the view's button scrolled into sight first. The thread is anchored at its
  // bottom, so a view that grew can have its buttons above the scroll area, and a click in a frame doesn't scroll
  // the thread for it.
  const press = async (id) => {
    const button = await frame.$(`#${id}`)
    await button.scrollIntoViewIfNeeded()
    await button.click()
    return frame.evaluate(() => window.pressed)
  }
  const allow = await (await frame.parentFrame().frameElement()).getAttribute("allow")
  check("the frame may not take focus without a press", /focus-without-user-activation 'none'/.test(allow ?? ""), allow)
  // With no press: Playwright's evaluate counts as one in the frame (userGesture) for 5 s (Chrome's
  // transient activation), so after that, the view sends them on a message from the host page.
  const opened = []
  page.context().on("page", (p) => opened.push(p.url()))
  await page.waitForTimeout(5500)
  await page.evaluate(() => document.querySelectorAll("iframe").forEach((f) => f.contentWindow.postMessage({ unpressed: true }, "*")))
  await page.waitForTimeout(500)
  const [unpressed, said, web] = (await frame.evaluate(() => window.unpressed)) ?? []
  check("ui/request-display-mode without a press is refused", unpressed?.result?.mode === "inline" && !(await page.getByRole("button", { name: "Close" }).isVisible()), unpressed)
  check("ui/message without a press is refused, and the message box stays empty", said?.result?.isError === true && (await composer.inputValue()) === "", { said, box: await composer.inputValue() })
  check("ui/open-link without a press is refused, even for https", web?.result?.isError === true && opened.length === 0, { web, opened })
  const before = await frame.evaluate(() => window.contexts.length)
  const full = await press("full")
  await page.waitForTimeout(500)
  const pane = await page.getByRole("button", { name: "Close" }).isVisible()
  const changed = await since(before)
  check("ui/request-display-mode fullscreen opens the pane and says so in the host context", full.result?.mode === "fullscreen" && pane && changed.displayMode === "fullscreen" && changed.containerDimensions?.height > 0, { full, pane, changed })
  const pip = await frame.evaluate(() => window.mode("pip"))
  check("pip is not granted: the mode stays", pip.result?.mode === "fullscreen", pip)
  const mid = await frame.evaluate(() => window.contexts.length)
  const inline = await press("inline")
  await page.waitForTimeout(500)
  const back = await since(mid)
  check("inline closes it again", inline.result?.mode === "inline" && back.displayMode === "inline" && back.containerDimensions?.maxHeight === 5000 && !(await page.getByRole("button", { name: "Close" }).isVisible()), { inline, back })

  // The pane: Esc leaves it, entering animates (unless reduced motion), size reports just after
  // leaving are ignored (goose's); inline, the frame is at most 75vh (VS Code's).
  const closeButton = page.getByRole("button", { name: "Close" })
  const proxyFrame = await frame.parentFrame().frameElement()
  const frameHeight = () => proxyFrame.evaluate((el) => el.getBoundingClientRect().height)
  await page.evaluate(() => {
    const animate = Element.prototype.animate
    window.animated = []
    Element.prototype.animate = function (keyframes, options) {
      window.animated.push(options)
      return animate.call(this, keyframes, options)
    }
  })
  // A resource with no _meta.ui gets goose's border, on the frame's container (prefersBorder ?? true).
  const box = await proxyFrame.evaluateHandle((el) => el.parentElement)
  const bordered = await box.evaluate((el) => getComputedStyle(el).borderTopWidth)
  check("inline, a resource that says nothing about a border gets one, on the frame's container", bordered === "1px", bordered)
  await frame.evaluate(() => window.size(200)) // inline, below the 75vh cap
  await page.waitForTimeout(300)
  const inlineBefore = await frameHeight()
  await press("full")
  await page.waitForTimeout(300)
  const animated = await page.evaluate(() => window.animated)
  check("entering the pane animates for 200 ms", animated.some((o) => o?.duration === 200), animated)
  await frame.evaluate(() => window.size(777)) // a report while in the pane
  await page.waitForTimeout(200)
  await composer.focus()
  await page.keyboard.press("Escape")
  await page.waitForTimeout(200)
  const stillOpen = await closeButton.isVisible()
  check("Esc in the composer leaves the pane open", stillOpen, stillOpen)
  await closeButton.focus()
  await page.keyboard.press("Escape")
  await frame.evaluate(() => window.size(123)) // at once: the view's reflow
  await page.waitForTimeout(400)
  const escaped = !(await closeButton.isVisible())
  check("Esc in the pane leaves it", escaped, escaped)
  const settled = await frameHeight()
  check("back inline, the frame has its inline height, not one reported in the pane", Math.round(settled) === Math.round(inlineBefore), { inlineBefore, settled })
  await frame.evaluate(() => window.size(456))
  await page.waitForTimeout(300)
  const resized = await frameHeight()
  check("a size report just after leaving it is ignored, a later one isn't", Math.round(settled) !== 123 && Math.round(resized) === 456, { settled, resized })
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.evaluate(() => (window.animated = []))
  await press("full")
  await page.waitForTimeout(300)
  const still = await page.evaluate(() => window.animated)
  await page.keyboard.press("Escape")
  await page.emulateMedia({ reducedMotion: null })
  check("not with reduced motion", still.length === 0, still)
  await page.waitForTimeout(400)
  await frame.evaluate(() => window.size(5000))
  await page.waitForTimeout(300)
  const capped = { frame: await frameHeight(), viewport: await page.evaluate(() => innerHeight) }
  check("inline, the frame is at most 75vh", capped.frame > 0 && capped.frame <= capped.viewport * 0.75 + 1, capped)

  const sent = await press("say")
  check("with a press its text goes into the message box", JSON.stringify(sent.result) === "{}" && (await composer.inputValue()) === "from the app", { sent, box: await composer.inputValue() })
  await composer.fill("")

  const links = await frame.evaluate(async () => [await window.link("javascript:alert(1)"), await window.link("file:///etc/hosts")])
  await page.waitForTimeout(300)
  check("ui/open-link refuses a scheme other than http(s), opening nothing", links.every((r) => r.result?.isError === true) && opened.length === 0, { links, opened })

  const state = { content: [{ type: "text", text: "Showing 07:04:03 UTC" }] }
  const replies = await frame.evaluate(async (s) => [await window.report(s), await window.report(s)], state) // the second: identical
  check("ui/update-model-context answers {}", replies.every((r) => JSON.stringify(r.result) === "{}"), replies)

  const second = fromApps(await send("And now?"))
  const first = "Showing 07:04:03 UTC"
  check("the next run carries the app's report", second.length === 1 && second[0].value === first, second)
  const third = fromApps(await send("Anything else?"))
  check("a run with no new report carries the latest again", third.length === 1 && third[0].value === first, third)

  await frame.evaluate(() => window.report({ content: [{ type: "text", text: "Showing 07:05:00 UTC" }] }))
  const fourth = fromApps(await send("And now?"))
  check("a new report replaces the last, on the run after it", fourth.length === 1 && fourth[0].value === "Showing 07:05:00 UTC", fourth)

  // structuredContent is for the app's UI, "not added to model context" (MCP Apps): only the text goes.
  await frame.evaluate(() => window.report({ content: [{ type: "text", text: "Showing 07:05:30 UTC" }], structuredContent: { time: "2026-11-22T07:05:30.000Z" } }))
  const structured = fromApps(await send("And now?"))
  check("an update with text and structuredContent carries only the text", structured.length === 1 && structured[0].value === "Showing 07:05:30 UTC", structured)
  await frame.evaluate(() => window.report({ structuredContent: { time: "2026-11-22T07:05:45.000Z" } }))
  const bare = fromApps(await send("And now?"))
  check("an update with only structuredContent leaves no report", bare.length === 0, bare)

  // The bridge prompts nothing for a resume run (internal/agui/input.go), so a report the app
  // makes while the turn waits on the user must still go with the next run that prompts.
  await send("List my GitHub repositories.")
  await frame.evaluate(() => window.report({ content: [{ type: "text", text: "Showing 07:06:00 UTC" }] }))
  const resume = await run(() => page.getByRole("button", { name: "Decline" }).click())
  check("the elicitation's resume run is a resume", Boolean(resume?.resume), resume?.resume)
  const next = fromApps(await send("And now?"))
  check("the next prompting run after it carries the report", next.length === 1 && next[0].value === "Showing 07:06:00 UTC", next)

  // The pane shows a view of this thread's, so another thread doesn't keep it open.
  await page.evaluate(() => {
    const root = document.getElementById("root")
    Object.assign(root.style, { backdropFilter: "blur(1px)", position: "relative", left: "40px", width: "calc(100% - 40px)" })
  })
  await page.getByRole("button", { name: "Expand view" }).first().click()
  await closeButton.waitFor({ state: "visible", timeout: 5000 })
  await page.waitForTimeout(600)
  // A host may draw the chat inside an element with backdrop-filter (transform, filter, contain), which
  // makes it the containing block of position: fixed. Here it is shifted 40px from the window's left.
  const rects = await page.evaluate(() => ({ pane: [...document.querySelectorAll("aside")].find((a) => a.querySelector('button[aria-label=Close], [data-slot*=close]') || a.textContent.includes("Close")).querySelector(":scope > * > div:last-child").getBoundingClientRect().toJSON() }))
  const expandedAt = await proxyFrame.evaluate((el) => el.getBoundingClientRect().toJSON())
  const same = ["left", "top", "width", "height"].every((k) => Math.abs(expandedAt[k] - rects.pane[k]) <= 1)
  check("the expanded view's frame is exactly over the pane, in a host's backdrop-filter", same && expandedAt.left > 0, { pane: rects.pane, frame: expandedAt })
  await page.locator('[data-slot="aui_thread-list-new"]').click()
  await page.waitForTimeout(400)
  const closed = !(await closeButton.isVisible())
  check("a new thread closes the pane", closed, closed)
} finally {
  await browser.close()
  vite.kill()
  sandbox.stop()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
