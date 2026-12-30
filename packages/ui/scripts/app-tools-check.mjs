// Checks MCP Apps' app-provided tools in a real browser, as model-context-check does: the demo app
// (apps/web, served by Vite) talks to a stub of the bridge's routes (page.route). The thread's first
// run replays traffic/claude-30-mcp-app, whose answer shows the get-time app; its resource is a view
// that prefers a border (_meta.ui.prefersBorder), declares `tools` and provides two, over two pages
// of tools/list: get_board (readOnlyHint true) and make_move (readOnlyHint false). Each later run's
// request body is what react-ag-ui sends; its events are what the bridge sends for the agent's call
// to a page tool (TOOL_CALL_*), for the harness's approval of an app call not yet shown (an
// interrupt naming no tool call, GO_SPEC "approval interrupt"), and for a history the page must
// replace (MESSAGES_SNAPSHOT), which unmounts the app's frame. The view loads in the sandbox proxy page the harness-ui command serves
// at sandbox.<its host> (sandbox-host.mjs), in its own AppBridge, whose tools useAppTools
// offers (mcp-apps.tsx). Outside the build.
// Usage: node packages/ui/scripts/app-tools-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { SANDBOX_URL, startSandbox } from "./sandbox-host.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core" // its install directory
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw) // a directory, or the package by name
const PORT = 5297
const origin = `http://localhost:${PORT}`

// The recorded run: the browser's response frames, in order (SSE events).
const rows = readFileSync(resolve(root, "traffic/claude-30-mcp-app/agui.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const runId = rows.find((r) => r.dir === "req" && r.path.endsWith("/runs")).id
// The thread the page created (POST /threads answers its id), not any response before the run.
const created = rows.find((r) => r.dir === "req" && r.method === "POST" && r.path === "/threads").id
const thread = JSON.parse(rows.find((r) => r.dir === "res" && r.id === created).frame).id
const recorded = rows.filter((r) => r.id === runId && r.dir === "res").map((r) => `${r.frame}\n\n`).join("")

const sse = (n, events) =>
  [{ type: "RUN_STARTED", threadId: thread, runId: `run-${n}` }, ...events, events.at(-1)?.type === "RUN_FINISHED" ? null : { type: "RUN_FINISHED", threadId: thread, runId: `run-${n}`, outcome: { type: "success" } }]
    .filter(Boolean)
    .map((e) => `data: ${JSON.stringify(e)}\n\n`)
    .join("")
const answer = (n) => [
  { type: "TEXT_MESSAGE_START", messageId: `run-${n}-1`, role: "assistant" },
  { type: "TEXT_MESSAGE_CONTENT", messageId: `run-${n}-1`, delta: "OK." },
  { type: "TEXT_MESSAGE_END", messageId: `run-${n}-1` },
]
const call = (n, name, args) => [
  { type: "TOOL_CALL_START", toolCallId: `call-${n}`, toolCallName: name, parentMessageId: `run-${n}-0` },
  { type: "TOOL_CALL_ARGS", toolCallId: `call-${n}`, delta: JSON.stringify(args) },
  { type: "TOOL_CALL_END", toolCallId: `call-${n}` },
]
// The harness's permission for an app call (claude-08-mcp's options), before its MCP call.
const approval = (n, tool) => ({
  type: "RUN_FINISHED",
  threadId: thread,
  runId: `run-${n}`,
  outcome: {
    type: "interrupt",
    interrupts: [
      {
        id: `run-${n}-2`,
        message: `mcp__web__${tool}`,
        reason: "tool_call",
        metadata: { acp: { content: [], options: [{ kind: "allow_once", name: "Yes", optionId: "allow-once" }, { kind: "reject_once", name: "No", optionId: "reject" }] } },
        responseSchema: { type: "object", properties: { approved: { type: "boolean" }, optionId: { type: "string" } }, required: ["approved"] },
      },
    ],
  },
})

// The view: it declares tools (listChanged), lists them over two pages, records each call, and
// adds a tool when told (window.addTool), sending notifications/tools/list_changed.
const html = `<!doctype html><html><body><p>board</p><script>
let next = 1
const pending = new Map()
const post = (m) => parent.postMessage({ jsonrpc: "2.0", ...m }, "*")
const request = (method, params) => new Promise((done) => { const id = next++; pending.set(id, done); post({ id, method, params }) })
const tools = [
  { name: "get_board", title: "Get board", description: "The board as it is.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "make_move", title: "Make move", description: "Plays a move.", inputSchema: { type: "object", properties: { square: { type: "string" } }, required: ["square"] }, annotations: { readOnlyHint: false } },
]
window.calls = []
window.lists = []
addEventListener("message", (e) => {
  const m = e.data
  if (!m || m.jsonrpc !== "2.0") return
  if (!m.method && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return }
  if (m.method === "tools/list") {
    window.lists.push(m.params ?? null)
    post({ id: m.id, result: m.params && m.params.cursor ? { tools: tools.slice(1) } : { tools: tools.slice(0, 1), nextCursor: "page-2" } })
  }
  if (m.method === "tools/call") {
    window.calls.push(m.params)
    if (m.params.name === "reset") return // never answered
    const result = m.params.name === "get_board"
      ? { content: [{ type: "text", text: "board: empty" }], structuredContent: { state: "empty" } }
      : { content: [], structuredContent: { moved: m.params.arguments.square } }
    post({ id: m.id, result })
  }
})
window.addTool = () => {
  tools.push({ name: "reset", inputSchema: { type: "object" } })
  post({ method: "notifications/tools/list_changed" })
}
request("ui/initialize", { appInfo: { name: "board", version: "0" }, appCapabilities: { tools: { listChanged: true } }, protocolVersion: "2026-01-26" }).then((r) => {
  window.initialized = r
  post({ method: "ui/notifications/initialized" })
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
  const appTools = (body) => (body?.tools ?? []).filter((t) => t.name.startsWith("app_"))
  // Keep the first name the agent saw for each tool, including across approval and teardown.
  const alias = (title) => runs.flatMap(appTools).find((t) => t.parameters.title === title)?.name
  // What the agent does next, by the user's last message; a run after a tool result answers.
  const scripted = {
    "Read the board.": (n) => call(n, alias("Get board"), {}),
    "Play e4.": (n) => [approval(n, alias("Make move"))],
    "Reset it.": (n) => call(n, alias("reset"), {}),
    "Start over.": (n) => [{ type: "MESSAGES_SNAPSHOT", messages: [{ id: "u-1", role: "user", content: "Start over." }] }, ...call(n, alias("Make move"), { square: "d4" })],
  }
  await page.route(`${origin}/agent/**`, (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname.slice("/agent".length)
    const json = (body) => route.fulfill({ contentType: "application/json", body: JSON.stringify(body) })
    const stream = (body) => route.fulfill({ contentType: "text/event-stream", body })
    if (req.method() === "GET" && path === "/threads") return json([])
    if (req.method() === "POST" && path === "/threads") return json({ id: thread })
    if (req.method() === "POST" && path === `/threads/${thread}/runs`) {
      const body = req.postDataJSON()
      runs.push(body)
      const n = runs.length
      if (n === 1) return stream(recorded)
      if (body.resume) return stream(sse(n, call(n, alias("Make move"), { square: "e4" })))
      const last = body.messages.at(-1)
      const next = last?.role === "user" && scripted[last.content]
      return stream(sse(n, next ? next(n) : answer(n)))
    }
    if (req.method() === "POST" && path === `/threads/${thread}/mcp-apps`) {
      const { method, params } = req.postDataJSON()
      if (method === "tools/list") return json({ tools: [{ name: "get-time", title: "Get time", inputSchema: { type: "object" } }] })
      if (method === "mcp-apps/read-resource") return json({ uri: params.uri, mimeType: "text/html;profile=mcp-app", html, meta: { prefersBorder: true } })
    }
    return route.fulfill({ status: 404, body: "" })
  })
  await page.goto("about:blank")
  await page.goto(`${origin}/`)

  const composer = page.getByRole("textbox").first()
  // Every run an action starts (a tool's result starts another), once the last is answered.
  const run = async (act) => {
    const n = runs.length
    await act()
    for (let i = 0; i < 150 && runs.length === n; i++) await page.waitForTimeout(100)
    let seen = -1
    while (seen !== runs.length) {
      seen = runs.length
      await page.waitForTimeout(1500)
    }
    return runs.slice(n)
  }
  const send = (text) => run(async () => (await composer.fill(text), await composer.press("Enter")))
  const toolResult = (bodies, id) => bodies.flatMap((b) => b.messages).find((m) => m.role === "tool" && m.toolCallId === id)

  await send("Show me the board.")
  let frame
  for (let i = 0; i < 300 && !frame; i++) { // 30 s: the sandbox host starts with go run
    for (const f of page.frames()) if (await f.evaluate(() => Boolean(window.initialized)).catch(() => false)) frame = f
    if (!frame) await page.waitForTimeout(100)
  }
  if (!frame) throw new Error("the view never initialized")
  const edge = await (await frame.parentFrame().frameElement()).evaluate((el) => ({ width: getComputedStyle(el.parentElement).borderTopWidth, radius: getComputedStyle(el.parentElement).borderTopLeftRadius })) // on the frame's container, as goose puts it
  check("a view that prefers a border has one inline, on its container (goose's)", edge.width === "1px" && edge.radius !== "0px", edge)
  const widths = await (await frame.parentFrame().frameElement()).evaluate((el) => ({ frame: el.getBoundingClientRect().width, box: el.parentElement.clientWidth })) // the container's content box, inside its border
  check("an inline view's frame is as wide as its container", Math.abs(widths.frame - widths.box) <= 1 && widths.box > 300, widths)
  for (let i = 0; i < 50 && (await frame.evaluate(() => window.lists.length)) < 2; i++) await page.waitForTimeout(100)
  const lists = await frame.evaluate(() => window.lists)
  check("the host lists the view's tools, every page", lists.length === 2 && lists[1]?.cursor === "page-2", lists)

  const [read, ...afterRead] = await send("Read the board.")
  const offered = appTools(read)
  check(
    "both tools reach the agent with distinct aliases and their original titles",
    offered.length === 2 && offered.every((t) => /^app_[a-zA-Z0-9_-]{1,50}$/.test(t.name)) && alias("Get board") && alias("Make move") && alias("Get board") !== alias("Make move"),
    offered.map((t) => t.name)
  )
  check(
    "each is marked untrusted, attributed, and the read-only one as such",
    offered.length === 2 && offered.every((t) =>
      t.description.startsWith("[UNTRUSTED") && t.description.includes("[Tool from the MCP app") &&
      t.description.includes("[READ-ONLY]") === (t.parameters.title === "Get board")
    ),
    offered.map((t) => t.description)
  )
  const readResult = toolResult(afterRead, `call-${runs.indexOf(read) + 1}`)
  check("the read-only one runs in the view and returns its result, marked untrusted", /\(untrusted\):\nboard: empty$/.test(readResult?.content ?? ""), readResult)

  await send("Play e4.")
  const card = page.getByRole("button", { name: /^(Yes|Approve)$/ })
  const asked = await card.isVisible().catch(() => false)
  const callsBefore = await frame.evaluate(() => window.calls.map((c) => c.name))
  check("the other asks for approval first, and has not run", asked && !callsBefore.includes("make_move"), { asked, calls: callsBefore })
  const [resume, ...afterMove] = await run(() => card.click())
  const moveResult = toolResult(afterMove, `call-${runs.indexOf(resume) + 1}`)
  check("an approved tool with no text returns its structured result", Boolean(resume?.resume) && moveResult?.content?.endsWith('{"moved":"e4"}'), moveResult)

  await frame.evaluate(() => window.addTool())
  await page.waitForTimeout(500)
  const [changed] = await send("Anything new?")
  const relisted = appTools(changed)
  check("a relist adds the new tool and keeps the first two aliases", relisted.length === 3 && alias("reset") && relisted.every((t) => t.name === alias(t.parameters.title)), relisted.map((t) => t.name))
  const reset = relisted.find((t) => t.name === alias("reset"))
  check("a tool without a description still tells the agent its name", reset?.description.endsWith(" reset"), reset?.description)

  // A call the view never answers: an error after Claude's 45 s, in VS Code's words.
  const started = Date.now()
  const [stall] = await send("Reset it.")
  let stalled
  for (let i = 0; i < 70 && !stalled; i++) {
    stalled = toolResult(runs.slice(runs.indexOf(stall)), `call-${runs.indexOf(stall) + 1}`)
    if (!stalled) await page.waitForTimeout(1000)
  }
  const waited = Math.round((Date.now() - started) / 1000)
  check("a call the view never answers fails after 45 s, in VS Code's words", /MCP app tool "reset" failed: .*timed out/i.test(stalled?.content ?? "") && waited >= 44 && waited < 55, { waited, stalled: stalled?.content })
  await run(() => page.waitForTimeout(0)) // the answer to its result

  const calls = await frame.evaluate(() => window.calls.length)
  const [over, ...afterOver] = await send("Start over.")
  const gone = !page.frames().includes(frame)
  const stale = toolResult(afterOver, `call-${runs.indexOf(over) + 1}`)
  check("the frame unmounts with its answer", gone, gone)
  check("then its tools are gone from the agent's toolkit", afterOver.length > 0 && afterOver.every((b) => appTools(b).length === 0), afterOver.map((b) => appTools(b).map((t) => t.name)))
  // The call can reach the old handler or assistant-ui's disabled fallback.
  check("and a call still on its way errors", Boolean(stale?.error) && (stale.content.includes('"make_move" is no longer available') || stale.content.includes(`"${alias("Make move")}" is disabled`)) && (gone || calls === (await frame.evaluate(() => window.calls.length))), stale)
} finally {
  await browser.close()
  vite.kill()
  sandbox.stop()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
