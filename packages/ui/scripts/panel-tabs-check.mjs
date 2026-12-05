// Artifacts in tabs, as the example host's Chat app composes them (examples/host/page/chat.tsx: <Artifacts onOpen>
// around AgentProvider, the open-order list, and PanelTabs of <ArtifactPanel id>), in a real browser: Vite (from
// apps/web) serves the modules, and a blank page renders that Chat against a stub of the bridge's routes (page.route)
// whose run calls `artifact` twice. Checks: two artifacts opened from their cards are two tabs, in the order opened;
// switching tabs shows the other; closing one removes it and shows the one left.
// Usage: node packages/ui/scripts/panel-tabs-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5288
const origin = `http://localhost:${PORT}`
const thread = "host-thread"
const sse = (events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")
const runs = [
  sse([
    { type: "RUN_STARTED", threadId: thread, runId: "r1" },
    { type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "artifact" },
    { type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: JSON.stringify({ title: "First doc", type: "document", content: "# First doc" }) },
    { type: "TOOL_CALL_END", toolCallId: "c1" },
    { type: "TOOL_CALL_START", toolCallId: "c2", toolCallName: "artifact" },
    { type: "TOOL_CALL_ARGS", toolCallId: "c2", delta: JSON.stringify({ title: "Second doc", type: "document", content: "# Second doc" }) },
    { type: "TOOL_CALL_END", toolCallId: "c2" },
    { type: "RUN_FINISHED", threadId: thread, runId: "r1", outcome: { type: "success", pendingToolCallIds: ["c1", "c2"] } },
  ]),
  sse([
    { type: "RUN_STARTED", threadId: thread, runId: "r2" },
    { type: "TEXT_MESSAGE_START", messageId: "m2", role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId: "m2", delta: "Made them." },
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
  await page.evaluate(async (chat) => {
    Object.assign(window, { $RefreshReg$: () => {}, $RefreshSig$: () => (type) => type, __vite_plugin_react_preamble_installed__: true })
    const cjs = (m) => m.default ?? m // Vite's prebundled CommonJS
    const React = cjs(await import("/@id/react"))
    const { createRoot } = cjs(await import("/@id/react-dom/client"))
    await import(`/@fs${chat.replace(/chat\.tsx$/, "index.css")}`) // the page's styles, so it's laid out as it is
    const { Chat } = await import(`/@fs${chat}`)
    createRoot(document.getElementById("root")).render(React.createElement(Chat))
  }, resolve(ui, "../../examples/host/page/chat.tsx"))

  const composer = page.getByRole("textbox").first()
  await composer.fill("Make a document.")
  await composer.press("Enter")
  for (let i = 0; i < 100 && served < runs.length; i++) await page.waitForTimeout(150)
  await page.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"]'), null, { timeout: 20000 })
  const look = () =>
    page.evaluate(() => ({
      tabs: [...document.querySelectorAll('[data-slot="tabs-trigger"]')].map((t) => ({ label: t.textContent, active: t.hasAttribute("data-active") })),
      shown: [...document.querySelectorAll('[data-slot="tabs-content"]')].filter((p) => !p.hidden).map((p) => p.querySelector('[data-slot="artifact-title"]')?.textContent ?? null),
    }))
  const open = async (title) => {
    await page.locator("[data-message-id]").getByText(title, { exact: true }).click()
    await page.waitForTimeout(400)
  }
  await open("Second doc")
  await open("First doc")
  let got = await look()
  check("two artifacts opened from their cards are two tabs, in the order opened", JSON.stringify(got.tabs.map((t) => t.label)) === '["Second doc","First doc"]', got.tabs)
  check("the one opened last is shown", got.tabs[1]?.active && JSON.stringify(got.shown) === '["First doc"]', got)
  await page.locator('[data-slot="tabs-trigger"]').filter({ hasText: "Second doc" }).click()
  await page.waitForTimeout(300)
  got = await look()
  check("switching tabs shows the other", got.tabs[0]?.active && JSON.stringify(got.shown) === '["Second doc"]', got)
  await page.locator('[data-slot="tabs-list"]').getByRole("button", { name: "Close" }).first().click()
  await page.waitForTimeout(300)
  got = await look()
  check("closing one removes it and shows the one left", JSON.stringify(got.tabs.map((t) => t.label)) === '["First doc"]' && JSON.stringify(got.shown) === '["First doc"]', got)
} finally {
  await browser.close()
  vite.kill()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
