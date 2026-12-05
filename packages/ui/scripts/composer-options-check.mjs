// In a real browser, the demo app shows the config options of a bridge golden output, served as the new thread's
// GET /options, and replays that recording's run. The composer's status (ComposerStatus):
// - splits the options as Zed's agent panel does, by ACP category (agent_ui config_options.rs:38-84@b47d928): the
//   model, thought_level and mode selects (and a speed boolean) are the row's; every other option is in the "Agent
//   Options" menu, a select as a "Name: Value" submenu and a boolean as a toggle item;
// - uses the width as the user chose (Zed wraps instead): in a narrow composer (a 320px or 400px window) the toolbar
//   is one line, attach, the menu, voice, send, and the menu holds every option and, last, "Context N%"; at the demo's
//   widest composer (a 1280px window) the pickers have a line of their own above the buttons', at most two lines.
// Everywhere: no control's text clipped, no two controls overlapping or out of the composer. A value picked or
// toggled in the menu is what the next run's state carries. Recordings: claude-34-new-thread-options (Claude's model,
// effort and mode selects, its Ultracode boolean) and claude-01-basic (its speed, Ultracode and agent selects too).
// Usage: node packages/ui/scripts/composer-options-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core"
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw)
const PORT = 5294
const STUB = 5394
const shots = process.env.SCREENSHOTS // a folder to keep a screenshot of the composer at each width in

// A recording's events, and the config options it starts with (in its snapshot, or the delta that adds them).
const load = (name) => {
  const events = readFileSync(resolve(root, `internal/agui/testdata/${name}.jsonl`), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
  const snapshot = events.find((e) => e.type === "STATE_SNAPSHOT")?.snapshot
  const added = events.flatMap((e) => (e.type === "STATE_DELTA" ? e.delta : [])).find((op) => op.path === "/configOptions")
  return {
    name,
    events,
    thread: events[0].threadId,
    configOptions: snapshot?.configOptions ?? added.value,
  }
}
const valueName = (o) => o.options.find((c) => c.value === o.currentValue)?.name ?? o.currentValue
// Zed's split (config_options.rs:38-84): what the row keeps, the rest is the menu's.
const inRow = (o, all) =>
  ((o.type === "select" && ["model", "thought_level", "mode"].includes(o.category)) || (o.type === "boolean" && o.category === "speed")) &&
  all.find((p) => p.type === o.type && p.category === o.category) === o

let rec // the recording the stub serves
const runs = [] // each run's RunAgentInput, as the page sent it
const stub = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname.replace(/^\/agent/, "")
  const json = (v, status = 200) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(v)))
  if (req.method === "GET" && path === "/threads") return json([])
  if (req.method === "GET" && path === "/options") return json({ configOptions: rec.configOptions })
  if (req.method === "GET" && path === "/capabilities") return json({}, 501)
  if (req.method === "POST" && path === "/threads") return json({ id: rec.thread })
  if (path === `/threads/${rec.thread}/state`) return (res.writeHead(200, { "content-type": "text/event-stream" }), undefined)
  if (req.method === "POST" && path === `/threads/${rec.thread}/runs`) {
    let body = ""
    req.on("data", (d) => (body += d))
    req.on("end", () => {
      const input = JSON.parse(body)
      runs.push(input)
      res.writeHead(200, { "content-type": "text/event-stream" })
      // The recording's run under this run's id. The options are the ones the page sent, as the bridge applies them:
      // its snapshot carries them and a delta that set them is left out.
      for (const e of events(input)) res.write(`data: ${JSON.stringify(e)}\n\n`)
      res.end()
    })
    return
  }
  json({}, 404)
})
const events = (input) =>
  rec.events
    .map((e) => ({
      ...e,
      ...(e.runId && { runId: input.runId }),
      ...(e.type === "STATE_SNAPSHOT" && {
        snapshot: { ...e.snapshot, configOptions: input.state?.configOptions },
      }),
    }))
    .filter((e) => !(e.type === "STATE_DELTA" && e.delta.some((op) => op.path.startsWith("/configOptions"))))
await new Promise((ok) => stub.listen(STUB, ok))

const vite = spawn("./node_modules/.bin/vite", ["--port", String(PORT), "--strictPort"], {
  cwd: resolve(root, "apps/web"),
  env: { ...process.env, AGENT_URL: `http://localhost:${STUB}` },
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

// A new thread on the recording, at a window `width` wide: the page, and a run sent and finished.
async function open(name, width) {
  rec = load(name)
  runs.length = 0
  const page = await browser.newPage({ viewport: { width, height: 800 } })
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto(`http://localhost:${PORT}/`)
  await page.locator('[aria-label^="Model: "]').first().waitFor({ state: "attached", timeout: 15000 }) // shown, or hidden in the compact arrangement
  await send(page, "hello")
  return page
}
async function send(page, text) {
  const composer = page.getByPlaceholder(/^Send a message/)
  const sent = runs.length
  await composer.fill(text)
  await composer.press("Enter")
  for (let t = 0; runs.length === sent; t += 100) {
    if (t > 15000) throw new Error("the run was never sent")
    await new Promise((ok) => setTimeout(ok, 100))
  }
  await page.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"]'), null, { timeout: 15000 })
  await page.waitForTimeout(300)
}
const composerRow = (page) => page.locator(".aui-composer-action-wrapper")
const lastSent = (id) => runs.at(-1)?.state?.configOptions?.find((o) => o.id === id)?.currentValue

// The composer's visible controls (its buttons, and a switch's whole label), where each is, whether its text is
// clipped (by it, or by a box inside it), the pairs that overlap, those out of the composer, and its lines (controls
// whose vertical centres are within 8px share one).
const layout = (page) =>
  composerRow(page).evaluate((row) => {
    const box = row.closest('[data-slot="input-group"]').getBoundingClientRect()
    const controls = [...row.querySelectorAll("button, label")]
      .filter((el) => !el.closest("label") || el.tagName === "LABEL")
      .filter((el) => el.getBoundingClientRect().width > 0)
    const rects = controls.map((el) => {
      const r = el.getBoundingClientRect()
      const shown = el.cloneNode(true)
      shown.querySelectorAll(".sr-only").forEach((s) => s.remove())
      const text = shown.textContent.trim()
      const boxes = [el, ...el.querySelectorAll("span:not(.sr-only)")].filter((b) => b.clientWidth > 0 && b.textContent.trim())
      return { name: el.getAttribute("aria-label") ?? text, width: Math.round(r.width), left: r.left, right: r.right, top: r.top, bottom: r.bottom, clipped: text !== "" && boxes.some((b) => b.scrollWidth > b.clientWidth) }
    })
    const overlaps = []
    for (const [i, a] of rects.entries())
      for (const b of rects.slice(i + 1)) if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlaps.push([a.name, b.name])
    const centres = rects.map((r) => (r.top + r.bottom) / 2).sort((a, b) => a - b)
    return {
      width: Math.round(box.width),
      controls: rects.map((r) => `${r.name || "(icon)"} ${r.width}`),
      names: rects.map((r) => r.name),
      clipped: rects.filter((r) => r.clipped).map((r) => r.name),
      overlaps,
      outside: rects.filter((r) => r.left < box.left - 1 || r.right > box.right + 1).map((r) => r.name),
      lines: centres.filter((c, i) => i === 0 || c - centres[i - 1] > 8).length,
    }
  })
function checkLaidOut(laid) {
  check(`(${laid.width}px composer) no control's text is clipped (scrollWidth <= clientWidth)`, laid.clipped.length === 0, laid.clipped)
  check(`(${laid.width}px composer) no two controls overlap`, laid.overlaps.length === 0, laid.overlaps)
  check(`(${laid.width}px composer) every control is inside the composer`, laid.outside.length === 0, laid.outside)
}
const picker = /^(Model|Effort|Mode): /
async function openMenu(page) {
  const button = composerRow(page).getByRole("button", { name: "Agent Options" })
  if (!(await button.isVisible())) return false
  await button.click()
  await page.getByRole("menu").waitFor()
  return true
}
// The open menu's entries: a select's "Name: Value", a boolean's "Name on|off".
const entries = (page) =>
  page
    .getByRole("menu")
    .locator('[role="menuitem"], [role="menuitemcheckbox"]')
    .evaluateAll((els) => els.map((e) => (e.getAttribute("role") === "menuitemcheckbox" ? `${e.textContent.trim()} ${e.getAttribute("aria-checked") === "true" ? "on" : "off"}` : e.textContent.trim())))
const expected = (options) => options.map((o) => (o.type === "select" ? `${o.name}: ${valueName(o)}` : `${o.name} ${o.currentValue ? "on" : "off"}`))

try {
  for (const width of [320, 400, 1280]) {
    console.log(`-- claude-34-new-thread-options, a ${width}px window`)
    const page = await open("claude-34-new-thread-options", width)
    const all = rec.configOptions
    const laid = await layout(page)
    console.log(`     controls (name, width): ${JSON.stringify(laid.controls)}; lines: ${laid.lines}`)
    if (shots) await composerRow(page).screenshot({ path: resolve(shots, `composer-${width}.png`) })
    checkLaidOut(laid)
    const percent = laid.names.find((n) => /% context$/.test(n))
    if (width < 1280) {
      check(`(${width}px) the toolbar is one line: attach, the menu, voice, send`, laid.lines === 1 && laid.names.join() === "Attach files,Agent Options,,Start voice input,Send message", { lines: laid.lines, names: laid.names })
      check(`(${width}px) no inline picker and no context label in the row`, !laid.names.some((n) => picker.test(n)) && !percent, laid.names)
      if (!(await openMenu(page))) {
        check(`(${width}px) the row has the Agent Options menu button`, false, laid.names)
      } else {
        // The row's options first, in the row's order, then the rest; then the context.
        const order = ["model", "thought_level", "mode"]
        const rowFirst = [...all.filter((o) => inRow(o, all)).sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category)), ...all.filter((o) => !inRow(o, all))]
        const listed = await entries(page)
        check(`(${width}px) the menu lists every option by name with its value`, listed.join("|") === expected(rowFirst).join("|"), listed)
        // The last usage the run reported, as the Context demo's formatTokens writes it.
        const usage = rec.events.flatMap((e) => (e.type === "STATE_DELTA" ? e.delta : [])).filter((op) => op.path === "/usage").at(-1).value
        const k = (v) => (v < 1000 ? String(v) : `${(v / 1000).toFixed(1).replace(/\.0$/, "")}k`)
        const want = [`Context ${Math.round((usage.used / usage.size) * 100)}%`, `${k(usage.used)} / ${k(usage.size)}`, ...(usage.cost ? ["Cost"] : [])]
        const tail = await page
          .getByRole("menu")
          .evaluate((m) => [...m.children].at(-1)?.innerText.split("\n").map((l) => l.trim()).filter(Boolean) ?? [])
        check(`(${width}px) the menu's last item is the context: "Context N%", its counts and its cost`, want.every((w) => tail.includes(w)), { want, tail })
        if (shots && width === 320) await page.screenshot({ path: resolve(shots, "composer-320-menu.png") })
        // The model, the mode and the boolean, each picked there; the next run carries all three.
        const model = all.find((o) => o.id === "model")
        const mode = all.find((o) => o.id === "mode")
        const ultra = all.find((o) => o.id === "ultracode")
        const pick = (o) => o.options.find((c) => c.value !== o.currentValue && c.value !== "default")
        for (const o of [model, mode]) {
          if (!(await page.getByRole("menu").count())) await openMenu(page)
          await page.getByRole("menuitem", { name: `${o.name}: ${valueName(o)}` }).click()
          await page.getByRole("menuitemradio", { name: pick(o).name }).click()
          await page.getByRole("menu").first().waitFor({ state: "detached" })
        }
        await openMenu(page)
        await page.getByRole("menuitemcheckbox", { name: ultra.name }).click()
        await page.keyboard.press("Escape")
        await send(page, "again")
        const got = [model, mode, ultra].map((o) => lastSent(o.id))
        check(`(${width}px) the model, the mode and Ultracode picked in the menu reach the next run's state`, got.join() === [pick(model).value, pick(mode).value, true].join(), got)
      }
    } else {
      check(`(${laid.width}px composer) at most two lines`, laid.lines <= 2, laid.lines)
      check(
        "model, effort and mode are pickers in the row, named with their values, and the context label is there",
        all.filter((o) => o.type === "select").every((o) => laid.names.includes(`${o.name}: ${valueName(o)}`)) && !!percent,
        laid.names,
      )
      check("the Ultracode boolean (category model_config) is not a switch in the row", !laid.names.includes("Ultracode"), laid.names)
      if (!(await openMenu(page))) check("the row has the Agent Options menu button", false, laid.names)
      else {
        const listed = await entries(page)
        check("the Agent Options menu holds the rest: Ultracode, off", listed.join() === "Ultracode off", listed)
      }
    }
    await page.close()
  }

  // A select in the menu: its "Name: Value" submenu, a value picked there, the next run's state.
  console.log("-- claude-01-basic, a 1280px window")
  const page = await open("claude-01-basic", 1280)
  const all = rec.configOptions
  const menu = all.filter((o) => !inRow(o, all))
  if (!(await openMenu(page))) check("the row has the Agent Options menu button", false, null)
  else {
    const listed = await entries(page)
    check("the Agent Options menu lists every other select by name and value (speed and Ultracode as selects, the agent)", listed.join("|") === expected(menu).join("|"), listed)
    const option = menu.find((o) => o.id === "agent")
    const pick = option.options.find((c) => c.value !== option.currentValue)
    await page.getByRole("menuitem", { name: `${option.name}: ${valueName(option)}` }).click()
    await page.getByRole("menuitemradio", { name: pick.name }).click()
    await send(page, "again")
    check(`picking ${option.name} → ${pick.name} in its submenu reaches the next run's state`, lastSent(option.id) === pick.value, lastSent(option.id))
  }
} finally {
  await browser.close()
  vite.kill()
  stub.close()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
