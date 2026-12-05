// In a real browser, the demo app talks to the harness-ui command over the replay agent on
// traffic/scripted-url-elicitation (the agent asks the user to open a link before it answers). The run that asks
// ends on an interrupt naming no tool call (RUN_STARTED, STATE_SNAPSHOT, RUN_FINISHED input_required), and
// react-ag-ui makes an empty assistant message for it, which stays empty once the answer's run opens a message of
// its own. An assistant message with no content shows no action bar (MessagePrimitive.If hasContent), while the link
// is asked and after the answer.
// Usage: node packages/ui/scripts/empty-message-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5296
const CLI = 8198

const cli = spawn("go", ["run", "./cmd/harness-ui", "-addr", `:${CLI}`, "--", "node", "traffic/replay-agent.mjs", "traffic/scripted-url-elicitation/acp.jsonl"], {
  cwd: root,
  stdio: ["ignore", "pipe", "pipe"],
  detached: true, // go run's child too, on stop
})
let log = ""
await new Promise((ok, fail) => {
  const seen = (d) => ((log += d), log.includes("harness-ui on") && ok())
  cli.stdout.on("data", seen)
  cli.stderr.on("data", seen)
  cli.on("exit", (code) => fail(new Error(`harness-ui exited (${code}):\n${log}`)))
})
const vite = spawn("./node_modules/.bin/vite", ["--port", String(PORT), "--strictPort"], {
  cwd: resolve(root, "apps/web"),
  env: { ...process.env, AGENT_URL: `http://localhost:${CLI}` },
  stdio: ["ignore", "pipe", "pipe"],
})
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
// Each assistant message: its text, and how many buttons its footer shows.
const messages = (page) =>
  page.locator('[data-slot="aui_assistant-message-root"]').evaluateAll((els) =>
    els.map((el) => ({
      text: el.querySelector('[data-slot="aui_assistant-message-content"]')?.textContent?.trim() ?? "",
      bar: el.querySelectorAll('[data-slot="aui_assistant-message-footer"] button').length,
    })),
  )
try {
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto(`http://localhost:${PORT}/`)
  const composer = page.getByPlaceholder(/^Send a message/)
  await composer.fill("List my GitHub repositories.")
  await composer.press("Enter")
  const open = page.getByRole("button", { name: /^Open$/ })
  await open.waitFor({ timeout: 15000 })
  const asking = await messages(page)
  check("while the link is asked, no empty assistant message shows an action bar", asking.length > 0 && asking.every((m) => m.text || !m.bar), asking)
  await open.click()
  await page.getByText("Connected: you have 3 repositories.").waitFor({ timeout: 15000 })
  await page.waitForTimeout(500)
  const answered = await messages(page)
  check(
    "after the answer, the empty message still shows none, and the answer has its own",
    answered.every((m) => m.text || !m.bar) && answered.some((m) => /Connected/.test(m.text) && m.bar),
    answered,
  )
} finally {
  await browser.close()
  vite.kill()
  try {
    process.kill(-cli.pid)
  } catch {}
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
