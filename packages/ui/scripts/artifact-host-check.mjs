// A host shows artifacts in a place of its own (a window, a tab), in a real browser: Vite (from apps/web) serves the
// modules, and a blank page composes <Artifacts onOpen> around AgentProvider, AgentThread and ArtifactPanels, against a
// stub of the bridge's routes (page.route) whose run calls `artifact` as claude-27-artifact does. assistant-ui's docs
// (Interactables, "Artifacts"): `openArtifact(id)` "is your own state setter"; its with-artifacts example draws the
// panel by the target's id. Checks: a card's click goes to onOpen (and opens nothing beside the thread); ArtifactPanel
// id shows that artifact; its close calls onClose; without onClose it has no close or return button.
// Usage: node packages/ui/scripts/artifact-host-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5296
const origin = `http://localhost:${PORT}`
const thread = "host-thread"
const sse = (events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")
const runs = [
  sse([
    { type: "RUN_STARTED", threadId: thread, runId: "r1" },
    { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "artifact" },
    { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: JSON.stringify({ title: "Host doc", type: "document", content: "# Host doc" }) },
    { type: "TOOL_CALL_END", toolCallId: "c1" },
    { type: "RUN_FINISHED", threadId: thread, runId: "r1", outcome: { type: "success", pendingToolCallIds: ["c1"] } },
  ]),
  sse([
    { type: "RUN_STARTED", threadId: thread, runId: "r2" },
    { type: "TEXT_MESSAGE_START", messageId: "m2", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m2", delta: "Made it." },
    { type: "TEXT_MESSAGE_END", messageId: "m2" },
    { type: "RUN_FINISHED", threadId: thread, runId: "r2", outcome: { type: "success" } },
  ]),
]

const vite = spawn("./node_modules/.bin/vite", ["--port", String(PORT), "--strictPort"], { cwd: resolve(ui, "../../apps/web"), stdio: ["ignore", "pipe", "pipe"] })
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
  const page = await browser.newPage({ viewport: { width: 1400, height: 860 } })
  page.on("pageerror", (e) => console.log("page error:", e.message))
  let served = 0
  await page.route(`${origin}/check.html`, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>check</title><body><div id=root style='height:100vh'></div></body>" }))
  await page.route(`${origin}/agent/**`, (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname.slice("/agent".length)
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
    if (req.method() === "GET" && path === "/threads") return json([])
    if (req.method() === "POST" && path === "/threads") return json({ id: thread })
    if (req.method() === "POST" && path === `/threads/${thread}/runs`) {
      const run = runs[served++]
      return run ? route.fulfill({ contentType: "text/event-stream", body: run }) : json({ error: "no run" }, 409)
    }
    return json({}, path === "/options" || path === "/capabilities" ? 501 : 404)
  })
  await page.goto("about:blank")
  await page.goto(`${origin}/check.html`)
  await page.evaluate(async (src) => {
    Object.assign(window, { $RefreshReg$: () => {}, $RefreshSig$: () => (type) => type, __vite_plugin_react_preamble_installed__: true })
    const cjs = (m) => m.default ?? m // Vite's prebundled CommonJS
    const React = cjs(await import("/@id/react"))
    const { createRoot } = cjs(await import("/@id/react-dom/client"))
    const { AgentProvider, AgentThread, ArtifactPanel, Artifacts, artifacts, artifactInstructions } = await import(`/@fs${src}/index.ts`)
    const h = React.createElement
    window.opens = []
    window.closes = 0
    // The host: its own window for the artifact it was asked to open, and one more by id with no onClose.
    function Host() {
      const [opened, setOpened] = React.useState(null)
      window.hostOpen = (target) => (window.opens.push(target), setOpened(target))
      return h(
        "div",
        { style: { display: "flex", height: "100%" } },
        h("div", { style: { flex: 1, minWidth: 0 } }, h(AgentThread)),
        h(ArtifactPanel),
        opened && h("div", { "data-pane": "window" }, h(ArtifactPanel, { id: opened.id, onClose: () => (window.closes++, setOpened(null)) })),
        opened && h("div", { "data-pane": "bare" }, h(ArtifactPanel, { id: opened.id }))
      )
    }
    const tree = h(
      Artifacts,
      { onOpen: (target) => window.hostOpen(target) },
      h(AgentProvider, { url: "/agent", toolkit: artifacts, instructions: artifactInstructions, interactables: true }, h(Host))
    )
    createRoot(document.getElementById("root")).render(tree)
  }, resolve(ui, "src"))

  const composer = page.getByRole("textbox").first()
  await composer.fill("Make a document.")
  await composer.press("Enter")
  for (let i = 0; i < 100 && served < runs.length; i++) await page.waitForTimeout(150)
  await page.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"]'), null, { timeout: 20000 })
  await page.getByText("Host doc", { exact: true }).last().click()
  await page.waitForTimeout(500)

  const look = () =>
    page.evaluate(() => {
      const asides = [...document.querySelectorAll("aside")]
      const of = (a) => ({
        title: a.querySelector('[data-slot="artifact-title"]')?.textContent ?? null,
        buttons: [...a.querySelectorAll('[data-slot="artifact-action"], [data-slot="artifact-close"]')].map((b) => b.getAttribute("aria-label")).filter((l) => /close|return/i.test(l ?? "")),
      })
      return {
        opens: window.opens,
        closes: window.closes,
        beside: asides.filter((a) => !a.closest("[data-pane]")).map(of),
        window: asides.filter((a) => a.closest('[data-pane="window"]')).map(of),
        bare: asides.filter((a) => a.closest('[data-pane="bare"]')).map(of),
      }
    })
  const got = await look()
  check("a card's click goes to onOpen, with its id and message", got.opens.length === 1 && got.opens[0].id === "c1" && typeof got.opens[0].messageId === "string", got.opens)
  check("with onOpen, nothing opens beside the thread", got.beside.length === 0, got.beside)
  check("ArtifactPanel id shows that artifact, with close and return", got.window[0]?.title === "Host doc" && got.window[0].buttons.length === 2, got.window)
  check("ArtifactPanel id without onClose has no close or return button", got.bare[0]?.title === "Host doc" && got.bare[0].buttons.length === 0, got.bare)
  await page.locator('[data-pane="window"] [data-slot="artifact-close"]').click()
  await page.waitForTimeout(300)
  const after = await look()
  check("its close calls onClose", after.closes === 1 && after.window.length === 0, { closes: after.closes, window: after.window })
} finally {
  await browser.close()
  vite.kill()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
