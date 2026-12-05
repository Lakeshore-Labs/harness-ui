// A host with chrome of its own (a desktop window's title bar) composes an artifact from its parts, in a real browser:
// Vite (from apps/web) serves the modules, and a blank page opens a thread from the thread list against a stub of the
// bridge's routes (page.route) whose thread has the shape claude-28-reopen-artifact records (an `artifact` call, here
// a web page, then two `update_artifact` calls). The host's bar holds the artifact's title (assistant-ui's
// unstable_useInteractableState) and the exported actions; under it, <ArtifactView id> with no Web Preview chrome.
// Checks: one header (the host's), no Web Preview navigation or console; the page drawn; the toggle switches to the
// source; copy puts the source on the clipboard; versions lists three; the page's frame takes the host's sandbox
// (ArtifactPreviewBody's iframe props, after its default, as WebPreviewBody's).
// SHOT=<file.png> also saves a screenshot of <ArtifactPanel id> on the same thread, to compare before and after a change.
// Usage: node packages/ui/scripts/artifact-parts-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5304
const origin = `http://localhost:${PORT}`
const thread = "parts-thread"
const id = "toolu_create"
const page1 = "<!doctype html><html><head><title>Clock</title></head><body><h1>Clock one</h1></body></html>"
const latest = "<!doctype html><html><head><title>Clock</title></head><body><h1>Clock three</h1><script>console.log('ticked')</script></body></html>"
const HOST_SANDBOX = "allow-scripts allow-forms allow-modals" // a host's own policy for the page's frame
const call = (callId, name, args) => ({ id: `${callId}-message`, role: "assistant", content: "", toolCalls: [{ id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
const result = (n, callId, content) => ({ id: `history-r${n}`, role: "tool", toolCallId: callId, content: JSON.stringify(content) })
const messages = [
  { id: "history-1", role: "user", content: "Make a clock page." },
  call(id, "artifact", { title: "Clock", type: "html", content: page1 }),
  result(1, id, { success: true }),
  { id: "history-2", role: "assistant", content: "Made it." },
  { id: "history-3", role: "user", content: "Change it twice." },
  call("toolu_update1", "update_artifact", { id, content: page1.replace("one", "two") }),
  result(2, "toolu_update1", { success: true, id }),
  call("toolu_update2", "update_artifact", { id, title: "Final clock", content: latest }),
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

// mode "host": the host's window (its bar, then ArtifactView); mode "panel": <ArtifactPanel id> in the same place.
async function open(mode) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 860 }, permissions: ["clipboard-read", "clipboard-write"] })
  const page = await context.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.route(`${origin}/check.html`, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>check</title><body><div id=root style='height:100vh'></div></body>" }))
  await page.route(`${origin}/agent/**`, (route) => {
    const req = route.request()
    const path = new URL(req.url()).pathname.slice("/agent".length)
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
    if (req.method() === "GET" && path === "/threads") return json([{ id: thread, title: "Clock thread", running: false }])
    if (req.method() === "POST" && path === `/threads/${thread}`) return json({ id: thread, messages, running: false })
    return json({}, path === "/options" || path === "/capabilities" ? 501 : 404)
  })
  await page.goto("about:blank")
  await page.goto(`${origin}/check.html`)
  const error = await page.evaluate(
    async ([src, mode, id, HOST_SANDBOX]) => {
      Object.assign(window, { $RefreshReg$: () => {}, $RefreshSig$: () => (type) => type, __vite_plugin_react_preamble_installed__: true })
      const cjs = (m) => m.default ?? m // Vite's prebundled CommonJS
      const React = cjs(await import("/@id/react"))
      const { createRoot } = cjs(await import("/@id/react-dom/client"))
      const { unstable_useInteractableState } = await import("/@id/@assistant-ui/react")
      await import(`/@fs${src}/../../../apps/web/src/index.css`) // the demo app's styles, so it's laid out as it is
      const ui = await import(`/@fs${src}/index.ts`)
      const { AgentProvider, AgentThread, ArtifactPanel, Artifacts, ThreadList, artifacts, artifactInstructions } = ui
      const { ArtifactView, ArtifactViewToggle, ArtifactVersions, ArtifactCopy, ArtifactPreviewBody } = ui
      if (mode === "host" && !(ArtifactView && ArtifactViewToggle && ArtifactVersions && ArtifactCopy)) return "the parts aren't exported"
      const h = React.createElement
      // A desktop window: its own title bar, with the artifact's title and actions, and the artifact under it.
      function HostWindow() {
        const [view, setView] = React.useState("preview")
        const [state] = unstable_useInteractableState(id)
        return h(
          "div",
          { style: { display: "flex", flexDirection: "column", height: "100%" } },
          h(
            "header",
            { "data-host-bar": "", style: { display: "flex", alignItems: "center", gap: 4, padding: 4, borderBottom: "1px solid #ccc" } },
            h("span", { "data-host-title": "", style: { flex: 1 } }, state?.title ?? ""),
            h(ArtifactViewToggle, { view, onViewChange: setView }),
            h(ArtifactVersions, { id }),
            h(ArtifactCopy, { id })
          ),
          h(ArtifactView, { id, view, className: "min-h-0 flex-1" }, h(ArtifactPreviewBody, { sandbox: HOST_SANDBOX }))
        )
      }
      const tree = h(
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
            h("div", { "data-pane": mode, style: { width: 640, display: "flex", flexDirection: "column" } }, mode === "host" ? h(HostWindow) : h(ArtifactPanel, { id }))
          )
        )
      )
      createRoot(document.getElementById("root")).render(tree)
      return null
    },
    [resolve(ui, "src"), mode, id, HOST_SANDBOX]
  )
  if (!error) {
    await page.getByText("Clock thread").first().click()
    await page.getByText("Updated it.").waitFor({ timeout: 20000 })
    await page.waitForTimeout(800)
  }
  return { page, context, error }
}

try {
  if (process.env.SHOT) {
    const { page, context } = await open("panel")
    const panel = page.locator('[data-pane="panel"]')
    await panel.screenshot({ path: process.env.SHOT, animations: "disabled" })
    await panel.locator('[aria-label="Edit the source"]').click()
    await page.mouse.move(0, 0)
    await page.waitForTimeout(300)
    await panel.screenshot({ path: process.env.SHOT.replace(/\.png$/, "-source.png"), animations: "disabled" })
    console.log(`saved ${process.env.SHOT} and its -source.png`)
    await context.close()
  }

  const { page, context, error } = await open("host")
  check("ArtifactView and its actions are exported", !error, error)
  if (!error) {
    const pane = page.locator('[data-pane="host"]')
    const chrome = await pane.evaluate((el) => ({
      hostBars: el.querySelectorAll("[data-host-bar]").length,
      title: el.querySelector("[data-host-title]")?.textContent,
      artifactHeaders: el.querySelectorAll('[data-slot="artifact-header"], [data-slot="artifact"]').length,
      navigation: el.querySelectorAll('[data-slot="web-preview-navigation"]').length,
      console: el.querySelectorAll('[data-slot="web-preview-console"]').length,
    }))
    check("one header, the host's (no artifact header, no Web Preview navigation or console)", chrome.hostBars === 1 && chrome.title === "Final clock" && !chrome.artifactHeaders && !chrome.navigation && !chrome.console, chrome)

    const heading = await pane.frameLocator("iframe").locator("h1").textContent({ timeout: 5000 }).catch((e) => e.message)
    check("the page is drawn", heading === "Clock three", heading)
    const sandbox = await pane.locator("iframe").getAttribute("sandbox")
    check("the page's frame takes the host's sandbox", sandbox === HOST_SANDBOX, sandbox)

    await pane.locator('[data-slot="artifact-action"][aria-label="Edit the source"]').click()
    const source = await pane.locator('textarea[aria-label="Artifact source"]').inputValue().catch((e) => e.message)
    check("the toggle switches to the source", source === latest, source.length)
    await pane.locator('[data-slot="artifact-action"][aria-label="Show the preview"]').click()
    const back = await pane.frameLocator("iframe").locator("h1").textContent({ timeout: 5000 }).catch((e) => e.message)
    check("and back to the preview", back === "Clock three", back)

    await pane.locator('[data-slot="artifact-action"][aria-label="Copy"]').click()
    const copied = await page.evaluate(() => navigator.clipboard.readText())
    check("copy puts the source on the clipboard", copied === latest, copied.length)

    await pane.locator('[aria-label$=" versions"]').click()
    await page.getByRole("menuitem").first().waitFor({ timeout: 5000 }).catch(() => {})
    const versions = await page.getByRole("menuitem").allTextContents()
    check("versions lists three", versions.length === 3, versions)
  }
  await context.close()
} finally {
  await browser.close()
  vite.kill()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
