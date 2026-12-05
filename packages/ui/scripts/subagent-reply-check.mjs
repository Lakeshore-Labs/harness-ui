// Pi Durable's background subagent (traffic/pi-11-background-subagent) hands its answer back as a linked pair of session
// messages: the child's view on the child's session (recipientMessageId) and the parent's view on the parent's
// (senderMessageId). Each shows in its own thread: the parent's as one row outside the card, the child's inside it.
// (pi-11 replays in the page fine: the prompts are sent in order, each after the last turn ends.)
// Usage: node packages/ui/scripts/subagent-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5294
const CLI = 8199
const recording = "traffic/pi-11-background-subagent/acp.jsonl"
const prompts = readFileSync(resolve(root, recording), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.msg?.method === "session/prompt").map((r) => r.msg.params.prompt[0].text)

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
try {
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto(`http://localhost:${PORT}/`)
  const composer = page.getByPlaceholder(/^Send a message/)
  for (const p of prompts) {
    await composer.fill(p)
    await composer.press("Enter")
    await page.getByText(p.slice(0, 40)).first().waitFor({ timeout: 20000 })
    await page.waitForTimeout(500)
    await page.locator(".aui-composer-cancel").waitFor({ state: "detached", timeout: 60000 }) // the turn ended
  }
  await page.getByText("Forty").first().waitFor({ timeout: 20000 })
  await page.waitForTimeout(1000)
  await page.locator('[data-slot="subagent"] [data-slot="trace-line"]').first().click() // the card folds once it ends
  await page.waitForTimeout(500)
  const got = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('[data-slot="session-message"]')]
    const has = (r) => /Forty/.test(r.textContent ?? "")
    return {
      outside: rows.filter((r) => !r.closest('[data-slot="subagent"]') && has(r)).length,
      inside: [...document.querySelectorAll('[data-slot="subagent"]')].filter(has).length, // the card's body, however it draws the reply
      cards: document.querySelectorAll('[data-slot="subagent"]').length,
    }
  })
  check("the child's reply is one row outside the card and its own view is in the card", got.outside === 1 && got.inside >= 1, got)
} finally {
  await browser.close()
  vite.kill()
  try {
    process.kill(-cli.pid)
  } catch {}
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
