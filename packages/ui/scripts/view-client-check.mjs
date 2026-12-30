// Checks MCP App views that take the host's MCP client (AgentProvider's mcpAppsClient, and
// McpAppView outside a thread) in a real browser: a host page (view-client/host.tsx, served by Vite)
// whose stub MCP server lives in the page, reached by the SDK's Client over its InMemoryTransport.
// The thread's run replays traffic/claude-30-mcp-app, whose answer shows an MCP app; the agent's
// routes are stubbed (page.route). The view's HTML comes from the host's client, the ext-apps SDK's
// AppBridge forwards its tools/call to it, and nothing goes to the thread's /mcp-apps route; a tool
// whose _meta.ui.visibility leaves out "app" is refused. The view loads in the sandbox proxy page
// the harness-ui command serves (sandbox-host.mjs). Outside the build.
// Usage: node packages/ui/scripts/view-client-check.mjs [path to playwright-core]
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { SANDBOX_URL, startSandbox } from "./sandbox-host.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core" // its install directory
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw) // a directory, or the package by name
const PORT = 5299
const origin = `http://localhost:${PORT}`

// The recorded run, and the thread the page created (as model-context-check.mjs reads them).
const rows = readFileSync(resolve(root, "traffic/claude-30-mcp-app/agui.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
const runId = rows.find((r) => r.dir === "req" && r.path.endsWith("/runs")).id
const created = rows.find((r) => r.dir === "req" && r.method === "POST" && r.path === "/threads").id
const thread = JSON.parse(rows.find((r) => r.dir === "res" && r.id === created).frame).id
const recorded = rows.filter((r) => r.id === runId && r.dir === "res").map((r) => `${r.frame}\n\n`).join("")
const app = JSON.parse(recorded.match(/"activityType":"mcp-apps","content":(\{.*?\}),"replace"/)[1]) // its resourceUri, serverId

const web = createRequire(resolve(root, "apps/web/package.json"))
const { createServer } = await import(pathToFileURL(web.resolve("vite")).href)
const { default: react } = await import(pathToFileURL(web.resolve("@vitejs/plugin-react")).href)
const sandbox = await startSandbox()
const vite = await createServer({ configFile: false, root: resolve(here, "view-client"), plugins: [react()], server: { port: PORT, strictPort: true }, logLevel: "error" })
await vite.listen()

const browser = await chromium.launch({ channel: "chrome" })
let failed = 0
const check = (name, ok, got) => {
  if (!ok) failed++
  console.log(`${ok ? "PASS" : "FAIL"} ${name}\n     got ${JSON.stringify(got)?.slice(0, 600)}`)
}
// The view's frame (the sandbox proxy's inner frame), once it has initialized.
const viewOf = async (page) => {
  for (let i = 0; i < 150; i++) {
    for (const f of page.frames()) if (await f.evaluate(() => Boolean(window.initialized)).catch(() => false)) return f
    await page.waitForTimeout(100)
  }
  throw new Error("the view never initialized")
}
const served = (page, method) => page.evaluate((m) => window.served.filter((s) => s.method === m), method)
try {
  // In a thread: AgentProvider's mcpAppsClient.
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  const routed = [] // every request to the thread's /mcp-apps route
  let offered = []
  await page.route(`${origin}/agent/**`, (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname.slice("/agent".length)
    const json = (body) => route.fulfill({ contentType: "application/json", body: JSON.stringify(body) })
    if (req.method() === "GET" && path === "/threads") return json([])
    if (req.method() === "POST" && path === "/threads") return json({ id: thread })
    if (req.method() === "POST" && path === `/threads/${thread}/runs`) {
      offered = req.postDataJSON().tools.map((t) => t.name)
      return route.fulfill({ contentType: "text/event-stream", body: recorded })
    }
    if (path.endsWith("/mcp-apps")) {
      routed.push(req.postDataJSON())
      if (req.postDataJSON().method === "tools/list") return json({ tools: [] })
      return route.fulfill({ status: 500, body: "the route was asked" })
    }
    return route.fulfill({ status: 404, body: "" })
  })
  await page.goto("about:blank")
  await page.goto(`${origin}/?sandbox=${encodeURIComponent(SANDBOX_URL)}`)
  const composer = page.getByRole("textbox").first()
  await composer.fill("What time is it on the server?")
  await composer.press("Enter")
  const view = await viewOf(page).catch((e) => (console.log(e.message), null))
  check("the host can register its own app_move alongside a view", Boolean(view) && offered.filter((name) => name === "app_move").length === 1, offered)
  check("the host is asked for a client for the view's server, in its thread", JSON.stringify(await page.evaluate(() => window.asked)) === JSON.stringify([{ serverId: app.serverId, threadId: thread }]), await page.evaluate(() => window.asked))
  check("the view's HTML is read through the host's client (resources/read on its ui:// URI)", (await served(page, "resources/read")).some((s) => s.params?.uri === app.resourceUri) && Boolean(view), await served(page, "resources/read"))
  const info = view && (await view.evaluate(() => window.initialized.result?.hostContext))
  check("toolInfo comes from the host's client (tools/list)", (await served(page, "tools/list")).length > 0, { toolInfo: info?.toolInfo, served: (await served(page, "tools/list")).length })
  if (view) {
    const called = await view.evaluate(() => window.call("get-time"))
    check("a tools/call from the view reaches the server through the host's client", called.result?.content?.[0]?.text === "called get-time" && (await served(page, "tools/call")).some((s) => s.params?.name === "get-time"), called)
    const appOnly = await view.evaluate(() => window.call("app-only"))
    check('a tool with visibility ["app"] is called', appOnly.result?.content?.[0]?.text === "called app-only", appOnly)
    const before = (await served(page, "tools/call")).length
    const refused = await view.evaluate(() => window.call("model-only"))
    const unknown = await view.evaluate(() => window.call("no-such-tool"))
    check('a tool with visibility ["model"] is refused, and never reaches the server', refused.error?.message === "Not a tool this app may call: model-only" && (await served(page, "tools/call")).length === before, refused)
    check("so is a tool the server doesn't list", Boolean(unknown.error) && (await served(page, "tools/call")).length === before, unknown)
    const read = await view.evaluate((uri) => window.read(uri), app.resourceUri)
    check("the SDK forwards the view's resources/read too", typeof read.result?.contents?.[0]?.text === "string", read.result?.contents?.[0]?.uri ?? read)
  }
  check("nothing goes to the thread's /mcp-apps route", routed.length === 0, routed)
  await page.close()

  // Outside a thread: McpAppView, from an mcp-apps activity's data, with the host's client.
  const outside = await browser.newPage()
  outside.on("pageerror", (e) => console.log("page error:", e.message))
  const asked = []
  await outside.route(`${origin}/agent/**`, (route) => (asked.push(route.request().url()), route.fulfill({ status: 404, body: "" })))
  await outside.goto("about:blank")
  await outside.goto(`${origin}/?outside&sandbox=${encodeURIComponent(SANDBOX_URL)}`)
  const lone = await viewOf(outside).catch((e) => (console.log(e.message), null))
  check("McpAppView draws the view outside a thread, its HTML from the host's client", Boolean(lone) && (await served(outside, "resources/read")).length > 0, await served(outside, "resources/read"))
  if (lone) {
    const ctx = await lone.evaluate(() => window.initialized.result?.hostContext)
    await outside.waitForTimeout(300)
    const width = Object.assign({}, ctx, ...(await lone.evaluate(() => window.notes.filter((n) => n.method === "ui/notifications/host-context-changed").map((n) => n.params))))?.containerDimensions?.width
    const place = await outside.evaluate(() => Math.round(document.getElementById("root").getBoundingClientRect().width))
    check("its host context: inline only, toolInfo from the client, its place's width", JSON.stringify(ctx?.availableDisplayModes) === '["inline"]' && ctx?.toolInfo?.tool?.name === "get-time" && width === place, ctx && { modes: ctx.availableDisplayModes, tool: ctx.toolInfo?.tool?.name, width, place })
    let notes = []
    for (let i = 0; i < 30 && notes.length < 2; i++) {
      notes = await lone.evaluate(() => window.notes.filter((n) => n.method === "ui/notifications/tool-input" || n.method === "ui/notifications/tool-result"))
      if (notes.length < 2) await outside.waitForTimeout(100)
    }
    check("it is given the call's input and result", notes.some((n) => n.method === "ui/notifications/tool-input" && n.params?.arguments?.zone === "UTC") && notes.some((n) => n.method === "ui/notifications/tool-result" && n.params?.content?.[0]?.text === "12:00"), notes)
    const called = await lone.evaluate(() => window.call("get-time"))
    const refused = await lone.evaluate(() => window.call("model-only"))
    check('its tools/call goes through the client, and a ["model"] tool is refused', called.result?.content?.[0]?.text === "called get-time" && Boolean(refused.error), { called, refused })
    const border = await (await (await lone.parentFrame().frameElement()).evaluateHandle((el) => el.parentElement)).evaluate((el) => el.classList.contains("border"))
    check("the resource's _meta.ui from resources/list applies (prefersBorder: false)", border === false, border)
  }
  check("and it asks the agent's routes nothing", asked.length === 0, asked)

  // A call that took no arguments: the view is still given its input, {}, before the result (the spec: the
  // host sends the complete tool-input, then the tool-result). A view that waits for its input before it
  // reads the result would otherwise stay blank.
  const bare = await browser.newPage()
  bare.on("pageerror", (e) => console.log("page error:", e.message))
  await bare.route(`${origin}/agent/**`, (route) => route.fulfill({ status: 404, body: "" }))
  await bare.goto(`${origin}/?outside&noinput&sandbox=${encodeURIComponent(SANDBOX_URL)}`)
  const empty = await viewOf(bare).catch((e) => (console.log(e.message), null))
  let given = []
  for (let i = 0; empty && i < 30 && given.length < 2; i++) {
    given = await empty.evaluate(() => window.notes.filter((n) => n.method === "ui/notifications/tool-input" || n.method === "ui/notifications/tool-result").map((n) => ({ method: n.method, arguments: n.params?.arguments })))
    if (given.length < 2) await bare.waitForTimeout(100)
  }
  if (empty) {
    await bare.waitForTimeout(500) // a second input would arrive by now
    given = await empty.evaluate(() => window.notes.filter((n) => n.method === "ui/notifications/tool-input" || n.method === "ui/notifications/tool-result").map((n) => ({ method: n.method, arguments: n.params?.arguments })))
  }
  check(
    "a call with no arguments: the view is given its input, {}, once, then its result",
    given.length === 2 && given[0]?.method === "ui/notifications/tool-input" && JSON.stringify(given[0]?.arguments) === "{}" && given[1]?.method === "ui/notifications/tool-result",
    given
  )
  await bare.close()
} finally {
  await browser.close()
  await vite.close()
  sandbox.stop()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
