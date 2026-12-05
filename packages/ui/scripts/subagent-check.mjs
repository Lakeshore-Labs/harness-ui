// In a real browser, the demo app talks to the harness-ui command over the replay agent on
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
const PORT = 5292
const CLI = 8197
const recording = "traffic/claude-37-subagent-approval/acp.jsonl"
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
// The card(s), and the child's work found outside them.
const look = (page) =>
  page.evaluate(() => {
    const cards = [...document.querySelectorAll('[data-slot="subagent"]')]
    const head = (c) => c.querySelector('[data-slot="trace-line"]')
    const outside = (re) => [...document.querySelectorAll('[data-slot="aui_assistant-message-content"]')].some((m) => {
      const clone = m.cloneNode(true)
      clone.querySelectorAll('[data-slot="subagent"], [data-slot="session-message"]').forEach((c) => c.remove())
      return re.test(clone.textContent ?? "")
    })
    return {
      cards: cards.map((c) => ({ title: head(c)?.textContent, status: head(c)?.dataset.status ?? null, body: c.querySelector('[data-slot="trace-collapsible-content"]')?.textContent ?? "" })),
      childOutside: outside(/mkdir -p sub-check|The command succeeded with no error output/),
      answer: outside(/The subagent reported/),
      // The child's reply to the parent: a message row in the parent, as Zed shows it.
      reply: [...document.querySelectorAll('[data-slot="session-message"]')].filter((r) => !r.closest('[data-slot="subagent"]')).map((r) => r.textContent),
    }
  })
try {
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto(`http://localhost:${PORT}/`)
  const composer = page.getByPlaceholder(/^Send a message/)
  await composer.fill(prompt)
  await composer.press("Enter")
  const approve = page.locator('[data-slot="subagent"]').getByRole("button", { name: /^(Yes|Approve)$/ })
  await approve.waitFor({ timeout: 20000 })
  const shot = (name) => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }) // SHOTS=dir: screenshots
  await page.waitForTimeout(500) // the message's fade-in
  await shot("1-asking")
  const asking = await look(page)
  check(
    "while the child asks, its card is running and open onto its command and the question, and nothing of it is outside",
    asking.cards.length === 1 && /^Running Create sub-check file/.test(asking.cards[0].title ?? "") && /mkdir -p sub-check/.test(asking.cards[0].body) && !asking.childOutside,
    asking,
  )
  await approve.click()
  await page.getByText("The subagent reported").first().waitFor({ timeout: 20000 })
  await page.waitForTimeout(800)
  const done = await look(page)
  await page.locator('[data-slot="subagent"] [data-slot="trace-line"]').first().click()
  await page.waitForTimeout(400)
  await shot("2-done-opened")
  await page.locator('[data-slot="subagent"] [data-slot="trace-line"]').first().click()
  check(
    "once it ends, one card says Ran and folds; the child's work is only in it; its reply and the parent's answer outside",
    done.cards.length === 1 && /^Ran Create sub-check file/.test(done.cards[0].title ?? "") && done.cards[0].status === null && !done.childOutside && done.answer && done.reply.filter((t) => /The command succeeded/.test(t)).length === 1,
    done,
  )
  await page.reload()
  await page.getByText("The subagent reported").first().waitFor({ timeout: 20000 })
  await page.waitForTimeout(800)
  await page.locator('[data-slot="subagent"] [data-slot="trace-line"]').first().click()
  await page.waitForTimeout(400)
  const reopened = await look(page)
  await shot("3-reopened")
  check(
    "reopened, the same: one card, Ran, its command and its report inside, nothing of the child outside",
    reopened.cards.length === 1 && /^Ran /.test(reopened.cards[0].title ?? "") && /The command succeeded/.test(reopened.cards[0].body) && !reopened.childOutside && reopened.answer && reopened.reply.filter((t) => /The command succeeded/.test(t)).length === 1,
    reopened,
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
