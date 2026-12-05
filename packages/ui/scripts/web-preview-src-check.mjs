// shadcn.io's Web Preview with a page at an address, in a real browser: Vite (from apps/web) serves the modules, and a
// blank page mounts its Usage example (WebPreview defaultUrl, the back, forward and reload buttons, WebPreviewUrl,
// WebPreviewBody) on a page this check serves (page.route counts each load). The address field shows the address, the
// frame loads it once, Reload loads it again and Back starts disabled; a WebPreviewBody `src` loads its own page in
// place of the preview's. Red on the trimmed copy (#200), which had no address field and only HTML (srcDoc) pages.
// A host that follows links in the page (its `url` set from the frame's location on load) gets the linked page loaded
// once, not twice: red on the registry's body, which sets `src` again whenever the address changes.
// Usage: node packages/ui/scripts/web-preview-src-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5306
const origin = `http://localhost:${PORT}`
const address = `${origin}/preview-page.html`
const other = `${origin}/other-page.html`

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

// A page that mounts the Web Preview; `src` is WebPreviewBody's own address, if any. Returns the page and its loads.
async function open(src, follow = false) {
  const loads = { [address]: 0, [other]: 0 }
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } })
  const errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  await page.route(`${origin}/check.html`, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>check</title><body><div id=root style='height:100vh'></div></body>" }))
  for (const url of [address, other])
    await page.route(url, (route) => {
      loads[url]++
      route.fulfill({ contentType: "text/html", body: `<!doctype html><title>page</title><h1>${url === address ? "Preview page" : "Other page"}</h1><a href="${other}">Other</a>` })
    })
  await page.goto("about:blank")
  await page.goto(`${origin}/check.html`)
  await page.evaluate(
    async ([src, address, bodySrc, follow]) => {
      Object.assign(window, { $RefreshReg$: () => {}, $RefreshSig$: () => (type) => type, __vite_plugin_react_preamble_installed__: true })
      const cjs = (m) => m.default ?? m // Vite's prebundled CommonJS
      const React = cjs(await import("/@id/react"))
      const { createRoot } = cjs(await import("/@id/react-dom/client"))
      const { WebPreview, WebPreviewBody, WebPreviewNavigation, WebPreviewNavigationButton, WebPreviewUrl } = await import(`/@fs${src}/components/web-preview.tsx`)
      const h = React.createElement
      // The host's side of following links: the address is its state, set from the frame's location as it loads.
      const Host = ({ children }) => {
        const [url, setUrl] = React.useState(address)
        const onLoad = (e) => setUrl(e.currentTarget.contentWindow.location.href)
        return children(follow ? { url, onUrlChange: setUrl } : { defaultUrl: address }, follow ? { onLoad } : {})
      }
      createRoot(document.getElementById("root")).render(h(Host, null, (preview, body) =>
        h(
          WebPreview,
          { ...preview, style: { height: 600 } },
          h(
            WebPreviewNavigation,
            null,
            h(WebPreviewNavigationButton, { action: "back", tooltip: "Go back" }, "←"),
            h(WebPreviewNavigationButton, { action: "forward", tooltip: "Go forward" }, "→"),
            h(WebPreviewNavigationButton, { action: "reload", tooltip: "Reload" }, "↻"),
            h(WebPreviewUrl)
          ),
          h(WebPreviewBody, { ...body, ...(bodySrc ? { src: bodySrc } : {}) })
        )
      ))
    },
    [resolve(ui, "src"), address, src, follow]
  )
  await page.waitForTimeout(1000)
  return { page, loads, errors }
}

const heading = (page) => page.frameLocator('[data-slot="web-preview-body"] iframe').locator("h1").textContent({ timeout: 5000 }).catch(() => null)

try {
  const { page, loads, errors } = await open()
  const field = page.getByRole("textbox", { name: "Address" })
  const shown = (await field.count()) ? await field.inputValue() : null
  check(`the address field shows the page's address (want ${address})`, shown === address, { shown, errors })
  const first = await heading(page)
  check("the frame loads the page at the address, once", first === "Preview page" && loads[address] === 1, { heading: first, loads: loads[address] })
  const back = page.getByRole("button", { name: "Go back" })
  check("Back is disabled with nothing to go back to", (await back.count()) > 0 && (await back.isDisabled()), { count: await back.count() })
  const reload = page.getByRole("button", { name: "Reload" })
  if (await reload.count()) {
    await reload.click()
    await page.waitForTimeout(800)
  }
  const again = await heading(page)
  check("Reload loads the page again", again === "Preview page" && loads[address] === 2, { heading: again, loads: loads[address] })
  await page.close()

  const body = await open(other)
  const own = await heading(body.page)
  check("WebPreviewBody src loads its own page in place of the preview's", own === "Other page" && body.loads[other] === 1 && body.loads[address] === 0, { heading: own, loads: body.loads, errors: body.errors })
  await body.page.close()

  const host = await open(undefined, true)
  await host.page.frameLocator('[data-slot="web-preview-body"] iframe').getByRole("link", { name: "Other" }).click()
  await host.page.waitForTimeout(1000)
  const followed = await heading(host.page)
  const at = await host.page.getByRole("textbox", { name: "Address" }).inputValue()
  check("a link followed in the page loads it once, its address shown", followed === "Other page" && host.loads[other] === 1 && at === other, { heading: followed, loads: host.loads, at, errors: host.errors })
  await host.page.close()
} finally {
  await browser.close()
  vite.kill()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
