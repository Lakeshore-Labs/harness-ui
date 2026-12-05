// Browser test of the workbench: the real Go host (built from ./examples/workbench) with four scripted ACP
// processes (fake-acp.mjs) standing in for the adapters, driven in Chromium.
// Usage: node --test test/browser.mjs   (from examples/workbench/page, after building the page into dist/)
// Env: WORKBENCH_BIN (a built host; else it is built to a temp file), WORKBENCH_DIST (page build, default ../dist),
//      PW_CHANNEL (browser channel, default chrome).
import { execFileSync, spawn } from "node:child_process"
import assert from "node:assert/strict"
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright-core"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "../../../..")
const dist = process.env.WORKBENCH_DIST ?? resolve(here, "../dist")
const tmp = mkdtempSync(join(tmpdir(), "workbench-browser-"))
const SEND_ALL = /^Send to \d+ agents?$/

// Provider name -> [adapter binary on PATH, key the fake agent answers with].
const harnesses = {
  "Claude Code": ["claude-agent-acp", "claude"],
  Codex: ["codex-acp", "codex"],
  Pi: ["openma-pi-acp", "pi"],
  Antigravity: ["agy", "agy"],
}
const names = Object.keys(harnesses)
const key = (name) => harnesses[name][1]

let bin = process.env.WORKBENCH_BIN
let browser
before(async () => {
  if (!bin) {
    bin = join(tmp, "workbench")
    execFileSync("go", ["build", "-o", bin, "./examples/workbench"], { cwd: root })
  }
  browser = await chromium.launch({ channel: process.env.PW_CHANNEL ?? "chrome" })
})
after(async () => {
  await browser?.close()
  rmSync(tmp, { recursive: true, force: true })
})

// workbench starts a host whose PATH holds a fake adapter for each harness but the `absent` ones, and opens
// the page. Everything it started is closed when the test ends.
async function workbench(t, { absent = [], connecting = "" } = {}) {
  const dir = mkdtempSync(join(tmp, "run-"))
  const ctl = join(dir, "ctl")
  const adapters = join(dir, "bin")
  mkdirSync(ctl)
  mkdirSync(adapters)
  for (const [name, [exe, k]] of Object.entries(harnesses)) {
    if (absent.includes(name)) continue
    writeFileSync(join(adapters, exe), `#!/bin/sh\nexec "${process.execPath}" "${join(here, "fake-acp.mjs")}" ${k}\n`)
    chmodSync(join(adapters, exe), 0o755)
  }
  const host = spawn(bin, ["-addr", "127.0.0.1:0", "-workspace", join(dir, "work"), "-assets", dist], {
    cwd: root,
    env: { PATH: `${adapters}:/usr/bin:/bin`, HOME: dir, FAKE_CTL: ctl, SLOW_ADAPTER: connecting ? key(connecting) : "" },
    stdio: ["ignore", "ignore", "pipe"],
  })
  let stderr = ""
  const url = await new Promise((ok, fail) => {
    host.stderr.on("data", (d) => {
      stderr += d
      const m = /Workbench: (http:\/\/127\.0\.0\.1:\d+)/.exec(stderr)
      if (m) ok(m[1])
    })
    host.on("exit", (code) => fail(new Error(`host exited (${code}):\n${stderr}`)))
  })
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  t.after(async () => {
    await page.close()
    if (host.exitCode === null && host.signalCode === null) {
      const stopped = new Promise((ok) => host.once("exit", ok))
      host.kill("SIGINT")
      await stopped
    }
  })
  page.on("pageerror", (e) => assert.fail(`page error: ${e.message}`))
  await page.goto("about:blank")
  await page.goto(url)

  const count = names.length - absent.length - Number(!!connecting)
  await page.getByRole("button", { name: `Send to ${count} agents` }).waitFor()
  const pane = (name) => page.getByRole("region", { name, exact: true })
  const shared = page.getByRole("textbox", { name: "Shared prompt" })
  return {
    page,
    pane,
    // What each fake agent was sent (its prompts and cancels), in order.
    got: (name) => (existsSync(`${ctl}/${key(name)}.log`) ? readFileSync(`${ctl}/${key(name)}.log`, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
    release: (name) => appendFileSync(`${ctl}/${key(name)}.release`, ""),
    sendAll: async (text) => {
      await shared.fill(text)
      await page.getByRole("button", { name: SEND_ALL }).click()
    },
    // A pane's own composer, its Send / Stop (assistant-ui's), as the user types in the thread itself.
    ask: async (name, text) => {
      const box = pane(name).getByRole("textbox")
      await box.fill(text)
      await box.press("Enter")
    },
    stop: (name) => pane(name).getByRole("button", { name: "Stop generating" }),
    says: (name, text) => pane(name).getByText(`${key(name)}: ${text}`).first(),
    // Every turn has ended: no pane has a Stop button.
    idle: () => page.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"]')),
  }
}
const allSee = (w, text) => Promise.all(names.map((n) => w.says(n, text).waitFor()))
const visible = (w) => Promise.all(names.map((n) => w.pane(n).isVisible()))

test("one send starts four overlapping turns, and all four show partial replies before any finishes", async (t) => {
  const w = await workbench(t)
  await w.page.getByRole("button", { name: "Send to 4 agents" }).waitFor()
  await w.sendAll("compare [hold]")
  await allSee(w, "partial")
  for (const n of names) {
    assert.equal(await w.says(n, "finished").count(), 0, `${n} finished early`)
    assert.deepEqual(w.got(n), [{ prompt: "compare [hold]" }], `${n} got the prompt once`)
  }
  names.forEach(w.release)
  await allSee(w, "partial finished")
  await w.idle()
})

test("focus, single-pane toggle and phone tabs keep every run going, by keyboard too", async (t) => {
  const w = await workbench(t)
  await w.sendAll("views [hold]")
  await allSee(w, "partial")

  await w.page.getByRole("button", { name: "Focus Codex" }).click()
  assert.deepEqual(await visible(w), [false, true, false, false])
  await w.page.getByRole("button", { name: "Show all agents" }).click()
  assert.deepEqual(await visible(w), [true, true, true, true])

  await w.page.setViewportSize({ width: 390, height: 800 })
  await w.page.getByRole("button", { name: "Show Pi" }).click()
  assert.deepEqual(await visible(w), [false, false, true, false])
  const antigravity = w.page.getByRole("button", { name: "Show Antigravity" })
  await antigravity.focus()
  await w.page.keyboard.press("Enter")
  assert.deepEqual(await visible(w), [false, false, false, true])

  names.forEach(w.release) // finished while their panes were hidden
  await w.page.setViewportSize({ width: 1280, height: 900 })
  await allSee(w, "partial finished")
  await w.idle()
})

test("a follow-up in one pane reaches only that harness", async (t) => {
  const w = await workbench(t)
  await w.sendAll("first")
  await allSee(w, "echo first")
  await w.ask("Pi", "just pi")
  await w.says("Pi", "echo just pi").waitFor()
  assert.deepEqual(w.got("Pi").map((m) => m.prompt), ["first", "just pi"])
  for (const n of names.filter((n) => n !== "Pi")) assert.deepEqual(w.got(n).map((m) => m.prompt), ["first"])
})

test("Stop in one pane cancels only that harness", async (t) => {
  const w = await workbench(t)
  await w.sendAll("stoppable [hold]")
  await allSee(w, "partial")
  await w.stop("Codex").click()
  await w.stop("Codex").waitFor({ state: "detached" })
  assert.deepEqual(w.got("Codex").at(-1), { cancel: true })
  for (const n of names.filter((n) => n !== "Codex")) {
    assert.equal(await w.stop(n).count(), 1, `${n} is still running`)
    assert.deepEqual(w.got(n), [{ prompt: "stoppable [hold]" }])
    w.release(n)
  }
  await Promise.all(["Claude Code", "Pi", "Antigravity"].map((n) => w.says(n, "partial finished").waitFor()))
  assert.equal(await w.says("Codex", "finished").count(), 0)
})

test("an approval is answered in its own pane and reaches only that harness", async (t) => {
  const w = await workbench(t)
  await w.sendAll("ask [approve]")
  const allow = (n) => w.pane(n).getByRole("button", { name: "Allow once" })
  await Promise.all(names.map((n) => allow(n).waitFor()))

  await allow("Claude Code").click()
  await w.says("Claude Code", "allowed").waitFor()
  await w.pane("Antigravity").getByRole("button", { name: "Reject" }).click()
  await w.says("Antigravity", "rejected").waitFor()
  for (const n of ["Codex", "Pi"]) {
    assert.equal(await allow(n).count(), 1, `${n} is still waiting`)
    assert.equal(await w.says(n, "allowed").count(), 0)
  }
  await allow("Codex").click()
  await allow("Pi").click()
  await w.says("Codex", "allowed").waitFor()
  await w.says("Pi", "allowed").waitFor()
  await w.idle()
})

test("the shared composer sends only to the selected recipients", async (t) => {
  const w = await workbench(t)
  await w.page.getByRole("checkbox", { name: "Codex" }).uncheck()
  await w.page.getByRole("checkbox", { name: "Antigravity" }).uncheck()
  await w.sendAll("two only") // its button now reads "Send to 2 agents"
  await w.says("Claude Code", "echo two only").waitFor()
  await w.says("Pi", "echo two only").waitFor()
  assert.deepEqual(w.got("Codex"), [])
  assert.deepEqual(w.got("Antigravity"), [])
})

test("with one harness absent, it is named unavailable and the other three stay usable", async (t) => {
  const w = await workbench(t, { absent: ["Antigravity"] })
  await w.pane("Antigravity").getByText(/unavailable/i).first().waitFor()
  await w.sendAll("three")
  for (const n of ["Claude Code", "Codex", "Pi"]) await w.says(n, "echo three").waitFor()
  assert.deepEqual(w.got("Antigravity"), [])
  await w.ask("Codex", "again")
  await w.says("Codex", "echo again").waitFor()
})

test("a connecting harness lets the other three send now", async (t) => {
  const w = await workbench(t, { connecting: "Codex" })
  await w.page.getByRole("textbox", { name: "Shared prompt" }).fill("start now")
  const send = w.page.getByRole("button", { name: "Send to 3 agents" })
  assert.equal(await send.isEnabled(), true)
  await send.click()
  for (const name of ["Claude Code", "Pi", "Antigravity"]) await w.says(name, "echo start now").waitFor()
  await w.page.getByText("Skipped Codex.", { exact: true }).waitFor()
  assert.deepEqual(w.got("Codex"), [])
})
