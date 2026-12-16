// The chat's modal resized over a framed page, in a real browser: the demo app (apps/web, served by Vite) as the modal
// (?layout=modal), over a sandboxed frame that fills the page, as a host that draws an app in a frame has it. A frame
// is its own document: the pointer over it goes to it, so the resize must keep it from the frame while it goes on.
// Usage: node packages/ui/scripts/modal-resize-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5313
const origin = `http://localhost:${PORT}`
const vite = spawn("./node_modules/.bin/vite", ["--port", String(PORT), "--strictPort"], { cwd: resolve(root, "apps/web"), stdio: ["ignore", "pipe", "pipe"] })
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
  await page.route(`${origin}/agent/**`, (route) =>
    new URL(route.request().url()).pathname === "/agent/threads" ? route.fulfill({ contentType: "application/json", body: "[]" }) : route.fulfill({ status: 501, body: "" }),
  )
  await page.goto(`${origin}/?layout=modal`)
  await page.locator(".aui-modal-button").waitFor()
  await page.evaluate(() => {
    const frame = Object.assign(document.createElement("iframe"), { srcdoc: "<button style='position:fixed;inset:0;width:100%;height:100%' onclick='this.textContent=\"clicked\"'>an app</button>" })
    frame.sandbox = "allow-scripts"
    frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0;z-index:1"
    document.body.append(frame)
    return new Promise((ok) => (frame.onload = ok))
  })
  await page.locator(".aui-modal-anchor").evaluate((e) => (e.style.zIndex = "2"))
  await page.locator(".aui-modal-button").click()
  await page.waitForTimeout(1000)
  const box = () => page.locator(".aui-modal-content").evaluate((e) => { const r = e.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } })
  const before = await box()
  const grip = await page.locator(".aui-modal-resize-handle").boundingBox()
  await page.mouse.move(grip.x + 14, grip.y + 2)
  await page.mouse.down()
  await page.mouse.move(grip.x - 136, grip.y - 98, { steps: 4 })
  await page.mouse.up()
  await page.waitForTimeout(300)
  const after = await box()
  check("dragged from its corner over a frame, the modal grows with the pointer", after.w === before.w + 150 && after.h === before.h + 100, { before, after })
  await page.mouse.move(300, 300)
  await page.waitForTimeout(200)
  check("released, it stays", (await box()).w === after.w, await box())
  await page.mouse.click(300, 300)
  const app = page.frames().find((f) => f.parentFrame())
  check("and the frame takes the pointer again", (await app.locator("button").textContent()) === "clicked", await app.locator("button").textContent())
} finally {
  await browser.close()
  vite.kill()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
