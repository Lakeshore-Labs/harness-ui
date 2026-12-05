// Checks the page tools (src/page) in a real browser, one fixture per review finding: Vite (from
// apps/web) serves the modules, Chrome loads them in a blank page. Outside the build.
// Usage: node packages/ui/scripts/page-tools-check.mjs [path to playwright-core]
import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { exercise, report } from "./page-tools-exercise.mjs"

const ui = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const web = resolve(ui, "../../apps/web")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core" // its install directory
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw) // a directory, or the package by name
const PORT = 5299
const origin = `http://localhost:${PORT}`

const vite = spawn("./node_modules/.bin/vite", ["--port", String(PORT), "--strictPort"], { cwd: web, stdio: ["ignore", "pipe", "pipe"] })
process.on("exit", () => vite.kill()) // also when the check fails before its finally: no Vite left holding the port
await new Promise((ok, fail) => {
  vite.stdout.on("data", (d) => String(d).includes("ready in") && ok())
  vite.on("exit", (code) => fail(new Error(`vite exited (${code})`)))
})

const browser = await chromium.launch({ channel: "chrome" })
let failed = 0
try {
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.route(`${origin}/check.html`, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>check</title><body></body>" }))
  await page.goto(`${origin}/check.html`)
  await page.evaluate(async (src) => {
    window.act = await import(`/@fs${src}/page/act.ts`)
    window.snap = await import(`/@fs${src}/page/snapshot.ts`)
    window.dom = await import(`/@fs${src}/vendor/playwright/injected/domUtils.ts`)
  }, resolve(ui, "src"))

  const check = async (name, html, fn, expected) => {
    const got = await page.evaluate(
      async ([html, fn]) => {
        document.body.innerHTML = html
        return await new Function(`return (${fn})()`)()
      },
      [html, String(fn)]
    )
    const ok = JSON.stringify(got) === JSON.stringify(expected)
    if (!ok) failed++
    console.log(`${ok ? "PASS" : "FAIL"} ${name}\n     got ${JSON.stringify(got)}${ok ? "" : `\n     expected ${JSON.stringify(expected)}`}`)
  }
  // The snapshot with the given predicate as the exclusion, then the module's own one back.
  const withOld = String(() => (fn) => {
    window.dom.setGlobalOptions({ excluded: (e) => e.matches(window.snap.PRIVATE), secret: window.snap.secret })
    try {
      return fn()
    } finally {
      window.dom.setGlobalOptions({ excluded: window.snap.isPrivate, secret: window.snap.secret })
    }
  })

  // N1: elements inside a private root reached directly, by aria-owns and by aria-labelledby.
  const owns = `<div role="list" aria-owns="x"></div><div data-harness-ui-private><div><span role="listitem" id="x">OWNED-SECRET</span></div></div>`
  await check("N1 aria-owns into a private root (old predicate leaks)", owns, `() => (${withOld})()(() => window.snap.snapshot().includes("OWNED-SECRET"))`, true)
  await check("N1 aria-owns into a private root (fixed)", owns, () => window.snap.snapshot().includes("OWNED-SECRET"), false)
  const named = `<input aria-labelledby="n"><div data-harness-ui-private><p><span id="n">4242 4242</span></p></div>`
  await check("N1 aria-labelledby into a private root (old predicate leaks)", named, `() => (${withOld})()(() => window.snap.snapshot().includes("4242"))`, true)
  await check("N1 aria-labelledby into a private root (fixed)", named, () => window.snap.snapshot().includes("4242"), false)
  await check(
    "N1 across a shadow root: isPrivate, and a key aimed inside one goes to the body",
    `<div data-harness-ui-private id="host"></div>`,
    () => {
      const input = document.createElement("input")
      document.getElementById("host").attachShadow({ mode: "open" }).append(input)
      const seen = []
      input.addEventListener("keydown", () => seen.push("input"))
      document.body.addEventListener("keydown", (e) => e.target === document.body && seen.push("body"))
      window.act.press("x", input)
      return { closest: !!input.closest(window.snap.PRIVATE), isPrivate: window.snap.isPrivate(input), seen }
    },
    { closest: false, isPrivate: true, seen: ["body"] }
  )

  // N2: implicit submission with an image button, which form.elements leaves out.
  const submits = String(() => (form, field) => {
    const log = []
    form.addEventListener("submit", (e) => {
      e.preventDefault()
      log.push(`submit by ${e.submitter?.name ?? "none"}`)
    })
    for (const b of document.querySelectorAll("button, input[type=image]")) for (const t of ["mousedown", "click"]) b.addEventListener(t, () => log.push(`${t} ${b.name}`))
    field.focus()
    window.act.press("Enter", field)
    log.push(`focus on ${document.activeElement.name}`)
    return log
  })
  await check(
    "N2 one field and an image button: the image button clicks once, focus stays",
    `<form><input name="q"><input type="image" name="go" alt="Go"></form>`,
    `() => (${submits})()(document.forms[0], document.querySelector("[name=q]"))`,
    ["click go", "submit by go", "focus on q"]
  )
  await check(
    "N2 two fields and an image button: still submits through it",
    `<form><input name="a"><input name="b"><input type="image" name="go" alt="Go"></form>`,
    `() => (${submits})()(document.forms[0], document.querySelector("[name=a]"))`,
    ["click go", "submit by go", "focus on a"]
  )
  await check(
    "N2 the default button is the first in tree order with the form as owner (form= outside)",
    `<button form="f" name="outside">Out</button><form id="f"><input name="q"><button name="inside">In</button></form>`,
    `() => (${submits})()(document.forms[0], document.querySelector("[name=q]"))`,
    ["click outside", "submit by outside", "focus on q"]
  )
  await check(
    "N2 a disabled default button (in a disabled fieldset): nothing happens",
    `<form><input name="q"><fieldset disabled><input type="image" name="go" alt="Go"></fieldset><button name="later">Later</button></form>`,
    `() => (${submits})()(document.forms[0], document.querySelector("[name=q]"))`,
    ["focus on q"]
  )
  await check(
    "N2 no default button, one blocking field: submits with no submitter",
    `<form><input name="q"><input type="checkbox" name="c"></form>`,
    `() => (${submits})()(document.forms[0], document.querySelector("[name=q]"))`,
    ["submit by none", "focus on q"]
  )
  await check(
    "N2 no default button, two blocking fields: nothing",
    `<form><input name="a"><input name="b"></form>`,
    `() => (${submits})()(document.forms[0], document.querySelector("[name=a]"))`,
    ["focus on a"]
  )

  // N3: a number field given " 5".
  await check("N3 number field given \" 5\"", `<input type="number">`, async () => {
    const el = document.querySelector("input")
    return { error: (await window.act.type(el, " 5")) ?? null, value: el.value }
  }, { error: null, value: "5" })

  // N5: Playwright's enabled check (fieldsets included), and its visible check (refused after the wait).
  await check(
    "N5 disabled controls are refused, and their handlers do not run",
    `<button disabled>B</button><fieldset disabled><button>F</button><input><select><option>o</option></select><textarea></textarea></fieldset><input readonly class="ro"><button hidden class="h">H</button>`,
    async () => {
      let clicks = 0
      for (const b of document.querySelectorAll("button")) b.addEventListener("click", () => clicks++)
      const [b, f] = document.querySelectorAll("button")
      const fs = document.querySelector("fieldset")
      const all = await Promise.all([
        window.act.click(b),
        window.act.click(f),
        window.act.type(fs.querySelector("input"), "x"),
        window.act.select(fs.querySelector("select"), ["o"]),
        window.act.type(fs.querySelector("textarea"), "x"),
        window.act.type(document.querySelector(".ro"), "x"),
        window.act.click(document.querySelector(".h")),
      ])
      const [disabledButton, fieldsetButton, fieldsetInput, fieldsetSelect, fieldsetTextarea, readonly, hidden] = all
      return { disabledButton, fieldsetButton, fieldsetInput, fieldsetSelect, fieldsetTextarea, readonly, hidden, clicks }
    },
    {
      disabledButton: "Element is not enabled",
      fieldsetButton: "Element is not enabled",
      fieldsetInput: "Element is not enabled",
      fieldsetSelect: "Element is not enabled",
      fieldsetTextarea: "Element is not enabled",
      readonly: "Element is not editable",
      hidden: "Element is not visible",
      clicks: 0,
    }
  )
  await check("N5 an enabled button still clicks", `<button>B</button>`, async () => {
    let clicks = 0
    document.querySelector("button").addEventListener("click", () => clicks++)
    return { error: (await window.act.click(document.querySelector("button"))) ?? null, clicks }
  }, { error: null, clicks: 1 })

  // N8 and report 4 #3: keys pressed as Playwright's keyboard.press presses them, compared with
  // Playwright's own on the same field: key, code, location and modifier flags of every event.
  const listen = () => {
    document.body.innerHTML = "<input>"
    window.keys = []
    window.keysOff?.abort()
    const { signal } = (window.keysOff = new AbortController())
    for (const t of ["keydown", "keyup"])
      window.addEventListener(t, (e) => window.keys.push(`${t} ${e.key} ${e.code} ${e.location}${e.shiftKey ? " shift" : ""}${e.ctrlKey ? " ctrl" : ""}${e.altKey ? " alt" : ""}${e.metaKey ? " meta" : ""}`), { capture: true, signal })
    document.querySelector("input").focus()
  }
  for (const combo of ["Shift+a", "Shift+A", "Shift+1", "Shift+KeyA", "Shift+Digit1", "Shift+Tab", "Control+Shift+K", "ControlOrMeta+a", "Alt+Shift+Equal", "Shift++", "+", "!", "Escape", "Numpad1", "Shift+Numpad1"]) {
    await page.evaluate(listen)
    await page.keyboard.press(combo)
    const theirs = await page.evaluate(() => (window.keysOff.abort(), window.keys))
    await page.evaluate(listen)
    const ours = await page.evaluate((combo) => (window.act.press(combo), window.keysOff.abort(), window.keys), combo)
    const ok = JSON.stringify(ours) === JSON.stringify(theirs)
    if (!ok) failed++
    console.log(`${ok ? "PASS" : "FAIL"} keys ${combo} as Playwright's\n     got ${JSON.stringify(ours)}${ok ? "" : `\n     Playwright ${JSON.stringify(theirs)}`}`)
  }
  // Unknown names: Playwright throws (on its own page: a throw leaves its Shift down); ours too, before any event.
  const blank = await browser.newPage()
  await blank.setContent("<input>")
  for (const combo of ["Foo+x", "Shift+Foo", "Foo"]) {
    const theirs = await blank.keyboard.press(combo).then(() => "no error", (e) => e.message.replace(/^keyboard\.press: /, "").split("\n")[0])
    await page.evaluate(listen)
    const ours = await page.evaluate((combo) => {
      let error = "no error"
      try {
        window.act.press(combo)
      } catch (e) {
        error = e.message
      }
      window.keysOff.abort()
      return { error, events: window.keys.length }
    }, combo)
    const ok = ours.error === theirs && ours.events === 0
    if (!ok) failed++
    console.log(`${ok ? "PASS" : "FAIL"} keys ${combo} throws as Playwright's\n     got ${JSON.stringify(ours)}, Playwright ${JSON.stringify(theirs)}`)
  }
  await blank.close()

  // Report 4 #1: enabled is Playwright's getAriaDisabled: aria-disabled on the element or an ancestor too.
  await check(
    "R4.1 aria-disabled controls are refused, and their handlers do not run",
    `<button aria-disabled="true">AD</button><div role="group" aria-disabled="true"><button>IN</button></div><input aria-disabled="true"><select aria-disabled="true"><option>o</option></select><fieldset disabled><legend><button>LEGEND</button></legend></fieldset>`,
    async () => {
      let clicks = 0
      const [ad, inside, legend] = document.querySelectorAll("button")
      for (const b of [ad, inside]) b.addEventListener("click", () => clicks++)
      const all = await Promise.all([window.act.click(ad), window.act.click(inside), window.act.type(document.querySelector("input"), "x"), window.act.select(document.querySelector("select"), ["o"])])
      return { snapshot: /button "AD" \[disabled\]/.test(window.snap.snapshot()), all, clicks, legend: (await window.act.click(legend)) ?? null }
    },
    { snapshot: true, all: ["Element is not enabled", "Element is not enabled", "Element is not enabled", "Element is not enabled"], clicks: 0, legend: null }
  )

  // Report 4 #2: actions wait for visible, enabled and editable, polled each frame, up to 5 s.
  await check(
    "R4.2 an element that becomes visible, enabled or editable is acted on once it is",
    `<button hidden class="h">H</button><button disabled class="d">D</button><input readonly class="r">`,
    async () => {
      const [h, d, r] = [".h", ".d", ".r"].map((c) => document.querySelector(c))
      let clicks = 0
      for (const b of [h, d]) b.addEventListener("click", () => clicks++)
      setTimeout(() => ((h.hidden = false), (d.disabled = false), (r.readOnly = false)), 300)
      const t0 = performance.now()
      const all = await Promise.all([window.act.click(h), window.act.click(d), window.act.type(r, "typed")])
      return { all, clicks, value: r.value, waited: performance.now() - t0 >= 300 }
    },
    { all: [null, null, null], clicks: 2, value: "typed", waited: true }
  )
  await check(
    "R4.2 an element that stays hidden is refused after Playwright MCP's 5 s action timeout",
    `<button hidden>H</button>`,
    async () => {
      const t0 = performance.now()
      const error = await window.act.click(document.querySelector("button"))
      const ms = performance.now() - t0
      return { error, afterTimeout: ms >= 5000 && ms < 5500 }
    },
    { error: "Element is not visible", afterTimeout: true }
  )

  // N9: click's event constructor.
  await check("N9 click is a PointerEvent, dblclick a MouseEvent", `<button>B</button>`, async () => {
    const b = document.querySelector("button")
    const log = []
    for (const t of ["click", "dblclick"]) b.addEventListener(t, (e) => log.push(`${t} ${e.constructor.name} ${e.pointerType ?? "-"}`))
    await window.act.click(b, true)
    return log
  }, ["click PointerEvent mouse", "click PointerEvent mouse", "dblclick MouseEvent -"])

  // N6: WebMCP tool names, through useWebMcpTools in a React root, with a long name registered twice.
  const names = await page.evaluate(async (src) => {
    // What @vitejs/plugin-react's index.html preamble installs, for its transformed modules.
    const { default: refresh } = await import("/@react-refresh")
    refresh.injectIntoGlobalHook(window)
    Object.assign(window, { $RefreshReg$: () => {}, $RefreshSig$: () => (type) => type, __vite_plugin_react_preamble_installed__: true })
    const cjs = (m) => m.default ?? m // Vite's prebundled CommonJS
    const React = cjs(await import("/@id/react"))
    const { createRoot } = cjs(await import("/@id/react-dom/client"))
    const long = "a".repeat(128)
    document.modelContext = {
      getTools: async () => [{ name: long }, { name: long }, { name: "search products" }, { name: "x".repeat(60) }].map((t) => ({ ...t, origin: location.origin, inputSchema: { type: "object" } })),
      addEventListener() {},
      removeEventListener() {},
    }
    Object.assign(window, { React, createRoot })
    const { useWebMcpTools } = await import(`/@fs${src}/page/tools.tsx`)
    document.body.innerHTML = "<div></div>"
    return await new Promise((done) => {
      function Probe() {
        const tools = useWebMcpTools()
        React.useEffect(() => void (Object.keys(tools).length && done(Object.keys(tools))), [tools])
        return null
      }
      createRoot(document.body.firstChild).render(React.createElement(Probe))
    })
  }, resolve(ui, "src"))
  const valid = names.every((n) => /^[a-zA-Z0-9_-]{1,64}$/.test(`mcp__web__${n}`)) && new Set(names).size === names.length
  if (!valid) failed++
  console.log(`${valid ? "PASS" : "FAIL"} N6 WebMCP names fit mcp__web__ in 64, distinct\n     got ${JSON.stringify(names.map((n) => `${n} (${n.length}, full ${n.length + 10})`))}`)

  // N4: the chat's zoom dialogs (portaled to the body), opened, are left out of the snapshot.
  const zoom = await page.evaluate(async (src) => {
    const { ImageZoom } = await import(`/@fs${src}/components/assistant-ui/elements/image.tsx`)
    const { MermaidZoom } = await import(`/@fs${src}/components/assistant-ui/elements/mermaid-diagram.tsx`)
    const h = window.React.createElement
    document.body.innerHTML = "<div></div>"
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><text>DIAGRAM-TEXT</text></svg>`
    window.createRoot(document.body.firstChild).render(h("div", null, h(ImageZoom, { src: "data:image/gif;base64,R0lGODlhAQABAAAAACw=", alt: "IMAGE-ALT" }, "zoom"), h(MermaidZoom, { svg }, "diagram")))
    await new Promise((r) => setTimeout(r, 100))
    document.querySelector("[aria-label='Click to zoom image']").click()
    document.querySelector("[aria-label='Expand diagram']").click()
    await new Promise((r) => setTimeout(r, 100))
    const dialogs = [...document.querySelectorAll("body > dialog[open]")]
    const text = window.snap.snapshot()
    return { open: dialogs.length, marked: dialogs.every((d) => window.snap.isPrivate(d)), leaks: ["Zoomed image", "Diagram", "IMAGE-ALT", "DIAGRAM-TEXT"].filter((t) => text.includes(t)) }
  }, resolve(ui, "src"))
  const zoomOk = JSON.stringify(zoom) === JSON.stringify({ open: 2, marked: true, leaks: [] })
  if (!zoomOk) failed++
  console.log(`${zoomOk ? "PASS" : "FAIL"} N4 the chat's open zoom dialogs are private and out of the snapshot\n     got ${JSON.stringify(zoom)}`)

  // browser_take_screenshot: an element by ref, the viewport where it is scrolled to, the full page,
  // and Playwright MCP's refusal of both; its answer is what react-ag-ui sends as the tool message.
  const shots = await page.evaluate(async (src) => {
    const { pageTools } = await import(`/@fs${src}/page/tools.tsx`)
    const { toAgUiMessages } = await import("/@id/@assistant-ui/react-ag-ui")
    const take = (args) => pageTools.browser_take_screenshot.execute(args, {})
    document.body.style.margin = "0"
    document.body.innerHTML = `<button style="width:200px;height:100px;border:0;background:rgb(255,0,0)">Box</button><div style="position:absolute;top:1000px;width:100%;height:50px;background:rgb(0,0,255)"></div><div style="height:3000px"></div>`
    const ref = window.snap.snapshot().match(/button "Box" \[ref=(e\d+)\]/)[1]
    const image = async (parts) => {
      const img = new Image()
      img.src = `data:${parts[1].source.mimeType};base64,${parts[1].source.value}`
      await img.decode()
      const c = document.createElement("canvas")
      ;[c.width, c.height] = [img.naturalWidth, img.naturalHeight]
      const g = c.getContext("2d")
      g.drawImage(img, 0, 0)
      return { text: parts[0].text, type: parts[1].type, mimeType: parts[1].source.mimeType, size: `${img.naturalWidth}x${img.naturalHeight}`, pixel: [...g.getImageData(10, 10, 1, 1).data.slice(0, 3)].join(",") }
    }
    const element = await take({ element: "the box", target: ref, type: "jpeg" })
    scrollTo(0, 1000)
    const viewport = await take({})
    const full = await take({ fullPage: true })
    const tool = toAgUiMessages([{ role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "browser_take_screenshot", args: {}, result: element }] }]).find((m) => m.role === "tool")
    return {
      element: await image(element),
      viewport: await image(viewport),
      full: { ...(await image(full)), page: `${document.documentElement.scrollWidth}x${document.documentElement.scrollHeight}` },
      both: await take({ target: ref, fullPage: true }),
      sent: Array.isArray(tool.content) && tool.content[1].type === "image" && tool.content[1].source.value === element[1].source.value,
      window: `${innerWidth}x${innerHeight}`,
    }
  }, resolve(ui, "src"))
  const wantShots = {
    element: { text: "Screenshot of the box", type: "image", mimeType: "image/jpeg", size: "200x100", pixel: "red" },
    viewport: { text: "Screenshot of viewport", type: "image", mimeType: "image/png", size: shots.window, pixel: "0,0,255" },
    full: { text: "Screenshot of full page", type: "image", mimeType: "image/png", size: shots.full.page, pixel: "255,0,0", page: shots.full.page },
    both: "Error: fullPage cannot be used with element screenshots.",
    sent: true,
    window: shots.window,
  }
  const red = shots.element.pixel.split(",").map(Number) // JPEG: near red
  if (red[0] > 240 && red[1] < 20 && red[2] < 20) shots.element.pixel = "red"
  const shotsOk = JSON.stringify(shots) === JSON.stringify(wantShots)
  if (!shotsOk) failed++
  console.log(`${shotsOk ? "PASS" : "FAIL"} browser_take_screenshot: element by ref, viewport, full page, both refused, sent as an image part\n     got ${JSON.stringify(shots)}${shotsOk ? "" : `\n     expected ${JSON.stringify(wantShots)}`}`)

  // A viewport screenshot of a scrolled page keeps a position:fixed element where Playwright's does:
  // at the top of the window (green header), not at its document offset.
  const fixed = await page.evaluate(async (src) => {
    const { pageTools } = await import(`/@fs${src}/page/tools.tsx`)
    document.body.style.margin = "0"
    document.body.innerHTML = `<div style="position:fixed;top:0;left:0;width:100%;height:50px;background:rgb(0,255,0)"></div><div style="height:3000px;background:rgb(255,255,255)"></div>`
    scrollTo(0, 1000)
    const parts = await pageTools.browser_take_screenshot.execute({}, {})
    const img = new Image()
    img.src = `data:${parts[1].source.mimeType};base64,${parts[1].source.value}`
    await img.decode()
    const c = document.createElement("canvas")
    ;[c.width, c.height] = [img.naturalWidth, img.naturalHeight]
    const g = c.getContext("2d")
    g.drawImage(img, 0, 0)
    const at = (y) => [...g.getImageData(10, y, 1, 1).data.slice(0, 3)].join(",")
    return { top: at(10), below: at(100) }
  }, resolve(ui, "src"))
  const fixedOk = JSON.stringify(fixed) === JSON.stringify({ top: "0,255,0", below: "255,255,255" })
  if (!fixedOk) failed++
  console.log(`${fixedOk ? "PASS" : "FAIL"} browser_take_screenshot: a fixed header stays at the top of a scrolled viewport\n     got ${JSON.stringify(fixed)}`)

  // An ordinary page whose root sets its own insets, not scrolled: the viewport keeps the root's
  // offset, as the page shows it and as before the page-of-no-origin path (review of PR #292).
  const inset = await page.evaluate(async (src) => {
    const { pageTools } = await import(`/@fs${src}/page/tools.tsx`)
    const style = document.head.appendChild(document.createElement("style"))
    style.textContent = "html{position:relative;top:40px;left:30px}"
    document.body.style.margin = "0"
    document.body.innerHTML = `<div style="width:100px;height:100px;background:rgb(255,0,0)"></div>`
    scrollTo(0, 0)
    const parts = await pageTools.browser_take_screenshot.execute({}, {})
    style.remove()
    const img = new Image()
    img.src = `data:${parts[1].source.mimeType};base64,${parts[1].source.value}`
    await img.decode()
    const c = document.createElement("canvas")
    ;[c.width, c.height] = [img.naturalWidth, img.naturalHeight]
    const g = c.getContext("2d")
    g.drawImage(img, 0, 0)
    const at = (x, y) => [...g.getImageData(x, y, 1, 1).data.slice(0, 3)].join(",")
    return { corner: at(10, 10), offset: at(40, 50) }
  }, resolve(ui, "src"))
  const insetOk = inset.corner !== "255,0,0" && inset.offset === "255,0,0"
  if (!insetOk) failed++
  console.log(`${insetOk ? "PASS" : "FAIL"} browser_take_screenshot: an ordinary page's root insets stay in the viewport\n     got ${JSON.stringify(inset)}`)

  // A page of no origin, as a host serves an app's page in a frame (CSP sandbox without
  // allow-same-origin): it can't read a child frame's document, and the screenshot still draws.
  // Its modules come from Vite, cross-origin to it, so they're given CORS on the way.
  const sandboxed = await browser.newPage()
  sandboxed.on("pageerror", (e) => console.log("page error:", e.message))
  await sandboxed.route(`${origin}/**`, async (route) => {
    if (route.request().url() === `${origin}/sandboxed.html`)
      return route.fulfill({ contentType: "text/html", headers: { "content-security-policy": "sandbox allow-scripts" }, body: "<!doctype html><title>sandboxed</title><body></body>" })
    const response = await route.fetch()
    await route.fulfill({ response, headers: { ...response.headers(), "access-control-allow-origin": "*" } })
  })
  await sandboxed.goto(`${origin}/sandboxed.html`)
  const opaque = await sandboxed.evaluate(async (src) => {
    const { default: refresh } = await import("/@react-refresh") // the preamble, as above
    refresh.injectIntoGlobalHook(window)
    Object.assign(window, { $RefreshReg$: () => {}, $RefreshSig$: () => (type) => type, __vite_plugin_react_preamble_installed__: true })
    const { pageTools } = await import(`/@fs${src}/page/tools.tsx`)
    const child = document.body.appendChild(document.createElement("iframe"))
    let childReadable = true
    try {
      void child.contentWindow.document
    } catch {
      childReadable = false
    }
    child.remove()
    document.body.style.margin = "0"
    document.body.innerHTML = `<div style="width:100%;height:3000px;background:rgb(0,0,255)"></div>`
    const parts = await pageTools.browser_take_screenshot.execute({}, {}).catch((e) => [{ text: `threw ${e?.name}: ${e?.message}` }])
    if (parts[1]?.type !== "image") return { origin, childReadable, shot: parts[0]?.text ?? parts }
    const img = new Image()
    img.src = `data:${parts[1].source.mimeType};base64,${parts[1].source.value}`
    await img.decode()
    const c = document.createElement("canvas")
    ;[c.width, c.height] = [img.naturalWidth, img.naturalHeight]
    const g = c.getContext("2d")
    g.drawImage(img, 0, 0)
    const jpeg = await pageTools.browser_take_screenshot.execute({ type: "jpeg" }, {})
    return { origin, childReadable, shot: parts[0].text, jpeg: jpeg[1].source.value.startsWith("/9j/"), size: `${img.naturalWidth}x${img.naturalHeight}`, pixel: [...g.getImageData(10, 10, 1, 1).data.slice(0, 3)].join(","), window: `${innerWidth}x${innerHeight}` }
  }, resolve(ui, "src"))
  const opaqueOk = JSON.stringify(opaque) === JSON.stringify({ origin: "null", childReadable: false, shot: "Screenshot of viewport", jpeg: true, size: opaque.window, pixel: "0,0,255", window: opaque.window })
  if (!opaqueOk) failed++
  console.log(`${opaqueOk ? "PASS" : "FAIL"} browser_take_screenshot: a page of no origin (CSP sandbox) is drawn\n     got ${JSON.stringify(opaque)}`)

  // Every page tool, once, by its snapshot's refs, in the ordinary page and in the page of no origin
  // (page-tools-exercise.mjs): the same calls and the same expectations in both.
  const callIn = (p) => (name, args = {}) =>
    p.evaluate(
      ([src, name, args]) =>
        import(`/@fs${src}/page/tools.tsx`).then((m) => m.pageTools[name].execute(args, {})).catch((e) => `threw ${e?.name}: ${e?.message}`),
      [resolve(ui, "src"), name, args]
    )
  const ordinary = await exercise(page, callIn(page))
  failed += report("an ordinary page", ordinary)
  // A screenshot that answers with an error, not an image, is reported as that answer.
  const erring = (await exercise(page, callIn(page), async () => "Error: x")).browser_take_screenshot
  const readable = JSON.stringify([erring.viewport.answer, erring.full.answer]) === JSON.stringify(["Error: x", "Error: x"])
  if (!readable) failed++
  console.log(`${readable ? "PASS" : "FAIL"} a screenshot's error answer is reported as it is\n     got ${JSON.stringify(erring).slice(0, 300)}`)
  const none = await exercise(sandboxed, callIn(sandboxed))
  const noneOrigin = none.origin === "null"
  if (!noneOrigin) failed++
  console.log(`${noneOrigin ? "PASS" : "FAIL"} the page of no origin has none\n     got ${JSON.stringify(none.origin)}`)
  failed += report("a page of no origin", none)
  await sandboxed.close()
} finally {
  await browser.close()
  vite.kill()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
