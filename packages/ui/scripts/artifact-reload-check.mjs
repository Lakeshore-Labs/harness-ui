// A thread reopened after a reload rebuilds its artifact from the history, in a real browser: Vite (from apps/web)
// serves the modules, and a blank page opens a thread from the thread list against a stub of the bridge's routes
// (page.route) whose thread (POST /threads/{id}) has the shape claude-28-reopen-artifact records: an `artifact` call,
// then two update calls, each with its result, named as the bridge names them in a history session/load replays
// (claude-28 history-7: `mcp__web__update_artifact`, as the reopen offers no `update_artifact`); and the data appbox's
// report has: a 205-line document, then an update that makes it a 1241-line page (type html, content replaced). assistant-ui rebuilds the instance's state from the thread
// when it is registered (core 0.3.37 Interactables.js, register: findModelKnownState). Cases: AgentChat artifacts,
// the card clicked once the thread is open; and a host's `<ArtifactPanel id>` mounted before the thread loads, as a
// window a host restores on reload. Each must show the latest title and content, and three versions.
// Usage: node packages/ui/scripts/artifact-reload-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5302
const origin = `http://localhost:${PORT}`
const thread = "reload-thread"
const id = "toolu_create"
const first = Array.from({ length: 205 }, (_, i) => `line ${i}`).join("\n")
const latest = "<!doctype html>\n" + Array.from({ length: 1240 }, (_, i) => `<p>${i}</p>`).join("\n")
// The bridge names a replayed update as the page tool it is (agui appName; claude-28 history-7 came as
// mcp__web__update_artifact, which assistant-ui skips, so the first version showed).
const update = "update_artifact"
const call = (callId, name, args) => ({ id: `${callId}-message`, role: "assistant", content: "", toolCalls: [{ id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
const result = (n, callId, content) => ({ id: `history-r${n}`, role: "tool", toolCallId: callId, content: JSON.stringify(content) })
const messages = [
  { id: "history-1", role: "user", content: "Write a plan." },
  call(id, "artifact", { title: "Plan", type: "document", content: first }),
  result(1, id, { success: true }),
  { id: "history-2", role: "assistant", content: "Made it." },
  { id: "history-3", role: "user", content: "Add two more steps and rename it." },
  call("toolu_update1", update, { id, title: "Plan v2", content: "# Plan\n\nOne.\n\nTwo." }),
  result(2, "toolu_update1", { success: true, id }),
  call("toolu_update2", update, { id, title: "Final plan", type: "html", content: latest }),
  result(3, "toolu_update2", { success: true, id }),
  { id: "history-4", role: "assistant", content: "Updated it." },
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

// A page whose tree `mode` builds: "chat" is AgentChat artifacts; "host" is <Artifacts onOpen> with a thread list, the
// thread and an <ArtifactPanel id> that is there from the start.
async function open(mode) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 860 } })
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.route(`${origin}/check.html`, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>check</title><body><div id=root style='height:100vh'></div></body>" }))
  await page.route(`${origin}/agent/**`, (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname.slice("/agent".length)
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
    if (req.method() === "GET" && path === "/threads") return json([{ id: thread, title: "Plan thread", running: false }])
    if (req.method() === "POST" && path === `/threads/${thread}`) return json({ id: thread, messages, running: false })
    return json({}, path === "/options" || path === "/capabilities" ? 501 : 404)
  })
  await page.goto("about:blank")
  await page.goto(`${origin}/check.html`)
  await page.evaluate(
    async ([src, mode, id]) => {
      Object.assign(window, { $RefreshReg$: () => {}, $RefreshSig$: () => (type) => type, __vite_plugin_react_preamble_installed__: true })
      const cjs = (m) => m.default ?? m // Vite's prebundled CommonJS
      const React = cjs(await import("/@id/react"))
      const { createRoot } = cjs(await import("/@id/react-dom/client"))
      const { AgentChat, AgentProvider, AgentThread, ArtifactPanel, Artifacts, ThreadList, artifacts, artifactInstructions } = await import(`/@fs${src}/index.ts`)
      const h = React.createElement
      const tree =
        mode === "chat"
          ? h(AgentChat, { url: "/agent", artifacts: true })
          : h(
              Artifacts,
              { onOpen: () => {} },
              h(
                AgentProvider,
                { url: "/agent", toolkit: artifacts, instructions: artifactInstructions, interactables: true },
                h(
                  "div",
                  { style: { display: "flex", height: "100%" } },
                  h("div", { style: { width: 240 } }, h(ThreadList)),
                  h("div", { style: { flex: 1, minWidth: 0 } }, h(AgentThread)),
                  h("div", { "data-pane": "window" }, h(ArtifactPanel, { id }))
                )
              )
            )
      createRoot(document.getElementById("root")).render(tree)
    },
    [resolve(ui, "src"), mode, id]
  )
  await page.getByText("Plan thread").first().click()
  await page.getByText("Updated it.").waitFor({ state: "attached", timeout: 20000 })
  await page.waitForTimeout(500)
  return page
}

// The panel's title, the length of its source (the code view's text area) and its versions; and the cards' titles.
async function look(page, panel) {
  const cards = await page.evaluate(() => [...document.querySelectorAll('[data-slot="artifact-card"]')].map((c) => c.textContent))
  const aside = page.locator(`${panel} aside:has([data-slot="artifact-title"])`).first()
  if (!(await aside.count())) return { cards, panel: null }
  const title = await aside.locator('[data-slot="artifact-title"]').textContent()
  const history = aside.locator('[aria-label$=" version"], [aria-label$=" versions"]')
  const versions = (await history.getAttribute("aria-label")) ?? null
  await aside.locator('[data-slot="artifact-action"][aria-label="Edit the source"]').first().click()
  const content = await aside.locator("textarea").inputValue()
  return { cards, panel: { title, versions, content: content.length } }
}

const want = { title: "Final plan", versions: "3 versions", content: latest.length }
const same = (got) => got?.title === want.title && got.versions === want.versions && got.content === want.content
try {
  const chat = await open("chat")
  await chat.getByText("Plan", { exact: true }).first().click()
  await chat.waitForTimeout(300)
  const one = await look(chat, "")
  check(`AgentChat artifacts: the reopened thread's card opens the latest (want ${JSON.stringify(want)})`, same(one.panel), one)
  await chat.close()

  const host = await open("host")
  const two = await look(host, '[data-pane="window"]')
  check(`<ArtifactPanel id> mounted before the thread loads shows the latest (want ${JSON.stringify(want)})`, same(two.panel), two)
  check("its cards show the artifact, not an empty one", two.cards.length > 0 && !two.cards.some((c) => /Untitled artifact|Preparing/.test(c)), two.cards)
  await host.close()
} finally {
  await browser.close()
  vite.kill()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
