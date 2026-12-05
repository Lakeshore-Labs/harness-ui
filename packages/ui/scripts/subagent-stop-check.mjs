// In a real browser, the demo app talks to the harness-ui command over the replay agent on
// traffic/claude-40-subagent-stop (Claude Code's Agent tool started a subagent running `sleep 60`; the user pressed
// Stop while it ran, and Claude reported the child idle, cancelled). Its card runs, then says Canceled, as Zed's
// from_reported_state reads a cancelled stop. (The rest of this header is subagent-check's, which this follows:)
// traffic/claude-37-subagent-approval (Claude Code's Agent tool started a subagent, which asked to run a shell command;
// the user allowed it). react-ag-ui nests a subagent only under the call that started it and Claude's names none, so
// live it folds the child's work into the parent's message and on reload gives it messages of its own. The child is
// shadcn.io's Subagent card (subagents.tsx): its line, open while it runs onto its tool line and its approval, which is
// answered there; once it ends, "Ran …", folded. Its work shows only in the card, live and after a reload, and the
// parent's answer stays outside it.
// Usage: node packages/ui/scripts/subagent-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5290
const CLI = 8196
const recording = "traffic/claude-40-subagent-stop/acp.jsonl"
const prompt = readFileSync(resolve(root, recording), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.msg?.method === "session/prompt").msg.params.prompt[0].text

const cli = spawn("go", ["run", "./cmd/harness-ui", "-addr", `:${CLI}`, "--", "node", "traffic/replay-agent.mjs", recording], {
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
const cards = (page) =>
  page.locator('[data-slot="subagent"] > [data-slot="trace-collapsible"] > button [data-slot="trace-line"], [data-slot="subagent"] [data-slot="trace-line"]').first().evaluate((el) => ({ title: el.textContent, status: el.dataset.status ?? null }))
try {
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto(`http://localhost:${PORT}/`)
  const composer = page.getByPlaceholder(/^Send a message/)
  await composer.fill(prompt)
  await composer.press("Enter")
  await page.locator('[data-slot="subagent"]').first().waitFor({ timeout: 20000 })
  const running = await cards(page)
  check("while the child runs, its card says Running", /^Running /.test(running.title ?? "") && running.status === "running", running)
  await page.getByRole("button", { name: /^(Stop|Cancel)/ }).first().click()
  await page.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"]'), null, { timeout: 20000 })
  await page.waitForTimeout(1500)
  const stopped = await cards(page)
  check("after Stop, the card says Canceled (the stopped turn's open work, as Zed marks it)", /^Canceled /.test(stopped.title ?? "") && stopped.status === "error", stopped)
  await page.reload()
  await page.locator('[data-slot="subagent"]').first().waitFor({ timeout: 20000 })
  await page.waitForTimeout(1000)
  const reopened = await cards(page)
  check("reopened, Claude's own report (idle, cancelled) says Canceled", /^Canceled /.test(reopened.title ?? "") && reopened.status === "error", reopened)
} finally {
  await browser.close()
  vite.kill()
  try {
    process.kill(-cli.pid)
  } catch {}
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
