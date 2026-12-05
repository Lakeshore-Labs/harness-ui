// A page reloaded while an approval waits shows the approval again, answerable, and the turn then ends (appbox's
// report: after a reload the card was gone and the turn stayed on "Thinking"). The CLI runs the replay agent on a
// recording where the agent asks: traffic/claude-02-approve (Claude asks before `git init`) and
// traffic/pi-07-codemode-approvals (Pi Durable asks twice under one codemode call, each for a page tool the page then
// runs). A reload is page-side only: the run outlives its request (GO_SPEC, "HTTP"), the bridge keeps holding the
// session and the agent's pending session/request_permission, and the reloaded page reopens the thread from its URL
// (?thread=) with POST /threads/{id} and rejoins with /threads/{id}/stream. None of that is ACP (the bridge already
// holds the session, so no session/load; session/list is answered whenever it comes), so the recording replays a
// reload as it is: the answer goes back as the response to the recorded permission request.
// Usage: node packages/ui/scripts/approval-reload-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const scenarios = [
  { recording: "traffic/claude-02-approve/acp.jsonl", reply: /empty Git repository/ },
  { recording: "traffic/pi-07-codemode-approvals/acp.jsonl", reply: /page title is/ },
]
let failed = 0
const check = (name, ok, got) => {
  if (!ok) failed++
  console.log(`${ok ? "PASS" : "FAIL"} ${name}\n     got ${JSON.stringify(got)}`)
}
const shown = (locator, timeout) => locator.waitFor({ timeout }).then(() => true, () => false)
const browser = await chromium.launch({ channel: "chrome" })
try {
  for (const [i, s] of scenarios.entries()) await scenario(s, 5303 + i, 8203 + i)
} finally {
  await browser.close()
}

async function scenario({ recording, reply }, PORT, CLI) {
  const lines = readFileSync(resolve(root, recording), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  const prompt = lines.find((r) => r.msg?.method === "session/prompt").msg.params.prompt[0].text
  const asked = lines.filter((r) => r.msg?.method === "session/request_permission").length
  const name = recording.split("/")[1]
  console.log(`-- ${name}`)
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
  const page = await browser.newPage()
  try {
    page.on("pageerror", (e) => console.log("page error:", e.message))
    await page.goto("about:blank")
    // Exercise the example’s saved harness URL on the Claude recording. Pi covers the single-agent CLI.
    const picker = name === "claude-02-approve"
    if (picker) {
      await page.route("**/agent/harnesses", (route) => route.fulfill({ json: [
        { id: "claude", name: "Claude Code", available: true, logo: "/assets/logos/claude.svg", url: "/agent" },
      ] }))
      await page.route("**/assets/logos/*", (route) => route.fulfill({
        path: resolve(root, "examples/host/assets/logos", new URL(route.request().url()).pathname.split("/").pop()),
      }))
    }
    await page.goto(`http://localhost:${PORT}/${picker ? "?picker=1" : ""}`)
    if (picker) await page.getByRole("link", { name: /Claude Code/ }).click()
    const composer = page.getByPlaceholder(/^Send a message/)
    await composer.fill(prompt)
    await composer.press("Enter")
    const yes = page.getByRole("button", { name: /^Yes$/ })
    const before = await shown(yes.first(), 20000)
    check("the approval shows before the reload", before, { url: page.url() })
    if (before) {
      await page.waitForTimeout(500)
      const url = page.url()
      await page.reload()
      const after = await shown(yes.first(), 20000)
      check("after the reload the approval shows again", after, { url, reloaded: page.url(), cards: await yes.count() })
      if (after) {
        let answered = 0
        for (; answered < asked; answered++) {
          if (!(await shown(yes.first(), 20000))) break
          await yes.first().click()
          await page.waitForTimeout(500)
        }
        const replied = await shown(page.getByText(reply).first(), 20000)
        const ended = await page.locator(".aui-composer-cancel").waitFor({ state: "detached", timeout: 20000 }).then(() => true, () => false)
        await page.waitForTimeout(500)
        if (picker) {
          const replies = page.locator('[data-role="assistant"]')
          const branded = replies.filter({ has: page.locator('img[src="/assets/logos/claude.svg"]') })
          check("each restored assistant reply identifies its harness", await branded.count() > 0 && await branded.count() === await replies.count(), await branded.count())
          await page.getByRole("button", { name: "New Thread" }).click()
          check("New Thread starts at harness selection before the composer", await shown(page.getByRole("link", { name: /Claude Code/ }), 5000) && await composer.count() === 0, page.url())
        }
        const done = /^done$/m.test(log) // the replay agent walked the whole recording
        check(`every approval (${asked}) is answered and the turn runs to its end (the agent's reply, no Stop left, the recording replayed to its end)`, answered === asked && replied && ended && done, { answered, replied, ended, done })
      }
    }
  } finally {
    await page.close()
    vite.kill()
    try {
      process.kill(-cli.pid)
    } catch {}
  }
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
