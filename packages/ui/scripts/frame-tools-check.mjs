// Checks the page tools across framed pages in a real browser: a host page (frame-tools/host.tsx,
// served by Vite) holds the ext-apps SDK's AppBridge for each of three frames, each of which offers
// the page tools on its own ext-apps App (offerPageTools), and passes each bridge with its iframe to
// useAppBridgeTools. As in Playwright's snapshot, the page's browser_snapshot has each frame's under
// its iframe, with refs f<N>e<M>, and the page tools act in a frame by its refs: one set of tools,
// none per frame. The check calls the tools as the agent would. Outside the build.
// Usage: node packages/ui/scripts/frame-tools-check.mjs [path to playwright-core]
import { createRequire } from "node:module"
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { exercise, report } from "./page-tools-exercise.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "../../..")
const pw = process.argv[2] ?? process.env.PLAYWRIGHT_CORE ?? "playwright-core" // its install directory
const { chromium } = await import(pw.includes("/") ? resolve(pw, "index.mjs") : pw) // a directory, or the package by name
// apps/web's Vite and React plugin, on the fixture.
const web = createRequire(resolve(root, "apps/web/package.json"))
const { createServer } = await import(pathToFileURL(web.resolve("vite")).href)
const { default: react } = await import(pathToFileURL(web.resolve("@vitejs/plugin-react")).href)
// sandboxed.html is served as a host serves an app's page: a page of no origin (CSP sandbox, no
// allow-same-origin), whose modules are then cross-origin to it (cors).
const sandbox = {
  name: "sandbox",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (req.url.startsWith("/sandboxed.html")) res.setHeader("content-security-policy", "sandbox allow-scripts")
      next()
    })
  },
}
const vite = await createServer({ configFile: false, root: resolve(here, "frame-tools"), plugins: [react(), sandbox], server: { port: 5298, strictPort: true, cors: true }, logLevel: "error" })
await vite.listen()

const browser = await chromium.launch({ channel: "chrome" })
let failed = 0
const check = (name, ok, got) => {
  if (!ok) failed++
  console.log(`${ok ? "PASS" : "FAIL"} ${name}\n     got ${JSON.stringify(got)?.slice(0, 400)}`)
}
try {
  const page = await browser.newPage()
  page.on("pageerror", (e) => console.log("page error:", e.message))
  await page.goto("about:blank")
  await page.goto("http://localhost:5298/")
  const call = (name, args = {}, kit = "pageTools") =>
    page.evaluate(
      ([name, args, kit]) =>
        Promise.resolve()
          .then(() => window[kit][name].execute(args, {}))
          .then((result) => ({ result }), (e) => ({ error: String(e?.message ?? e) })),
      [name, args, kit]
    )
  const frameRefs = (text) => text.match(/\[ref=f\d+e\d+\]/g) ?? []
  // Once every frame has listed its tools (the hostile one, "Open report", too), all are in the snapshot.
  let snap = ""
  for (let i = 0; i < 100 && !(/Frame 1/.test(snap) && /Frame 2/.test(snap) && /Open report/.test(snap)); i++) {
    snap = (await call("browser_snapshot").catch(() => ({}))).result ?? ""
    await page.waitForTimeout(100)
  }
  const views = await page.evaluate(() => Object.keys(window.toolkit ?? {}))
  check("the frames add no tools of their own: the page tools are the page's, one set", views.length === 0, views)
  const under = /- iframe \[ref=e\d+\]:\n(\s+)- [\s\S]*Frame 1[\s\S]*- iframe \[ref=e\d+\]:\n\s+- [\s\S]*Frame 2/.test(snap)
  const prefixes = new Set(frameRefs(snap).map((r) => /f(\d+)/.exec(r)[1]))
  check("the page's snapshot has each frame's under its iframe, its refs named for its frame", under && prefixes.size === 3 && /Host page/.test(snap), snap)

  // A frame's Count button: the line right after its heading.
  const ref = (n) => new RegExp(`heading "Frame ${n}"[^\\n]*\\n\\s*- button "Count" \\[ref=(f\\d+e\\d+)\\]`).exec(snap)?.[1]
  const counts = () => Promise.all(page.frames().slice(1).map((f) => f.evaluate(() => [document.querySelector("h1").textContent, document.querySelector("p").textContent])))
  const clicked = ref(1) ? await call("browser_click", { element: "Count", target: ref(1) }) : { error: "no ref" }
  const after = await counts()
  check(
    "browser_click by a frame's ref acts in that frame only, and answers with the page",
    /count: 1/.test(clicked.result ?? "") && /Host page/.test(clicked.result ?? "") && after.some(([h, p]) => h === "Frame 1" && p === "count: 1") && after.some(([h, p]) => h === "Frame 2" && p === "count: 0"),
    { clicked: clicked.result?.slice(0, 300) ?? clicked, after }
  )

  const host = /button "Host button" \[ref=(e\d+)\]/.exec(snap)?.[1]
  const hostClick = host ? await call("browser_click", { element: "Host button", target: host }) : { error: "no host ref" }
  check("a ref of the page's own still acts in the page", /Host clicked/.test(hostClick.result ?? ""), hostClick.result?.slice(0, 200) ?? hostClick)

  const shot = ref(2) ? await call("browser_take_screenshot", { element: "Count", target: ref(2) }) : { error: "no ref" }
  const [label, image] = Array.isArray(shot.result) ? shot.result : []
  check("browser_take_screenshot by a frame's ref is drawn by the frame", /Screenshot of/.test(label?.text ?? "") && image?.type === "image" && image.source?.value?.length > 100, shot.result?.[0] ?? shot)

  const hostShot = await call("browser_take_screenshot")
  const hostile = [...snap.matchAll(/- iframe \[ref=(e\d+)\]/g)].at(-1)?.[1]
  const hostileShot = await call("browser_take_screenshot", { target: hostile })
  check(
    "a frame that answers no picture is said to be missing, and is an error as the target",
    /1 framed page .*not drawn/.test(hostShot.result?.at(-1)?.text ?? "") && /^Error: .*can't be drawn/.test(hostileShot.result ?? ""),
    { host: hostShot.result?.filter?.((p) => p.type === "text") ?? hostShot, hostile: hostileShot.error ?? hostileShot.result }
  )

  // A name that looks like a ref stays as it is; only the element's own ref is the frame's.
  check("a name that looks like a ref is not renamed", /button "Looks like \[ref=e1\]" \[ref=f\d+e\d+\]/.test(snap), snap.match(/.*Looks like.*/g))

  // A frame names only its own elements: a ref in its snapshot that is not its own e<M> is dropped.
  const forged = snap.match(/.*(Open report|forged).*/g) ?? []
  const own = /"Third forged" \[ref=(f\d+)e2\]$/.exec(forged[2] ?? "")?.[1] // the hostile frame's own prefix
  const refsOk = forged.every((l) => (l.match(/\[ref=[^\]]*\]/g) ?? []).every((r) => own && new RegExp(`^\\[ref=${own}e\\d+\\]$`).test(r)))
  check("a frame's snapshot can't name the page's or another frame's elements", forged.length === 5 && refsOk && !/\[ref=/.test(forged[0] + forged[1]), forged)

  // List in reverse order. The last frame has its own toolkit, as a chat does beside the page.
  const before = ref(1)
  const moves = () => page.evaluate(() => Object.fromEntries(Object.entries(window.toolkit).map(([id, t]) => [t.parameters.title, id])))
  for (const n of [3, 2, 1]) {
    await page.frames()[n].evaluate(() => window.offerMove())
    await page.waitForFunction((n) => Object.values(window.toolkit).some((t) => t.parameters.title === `Move ${n}`), n)
  }
  const ids = await moves()
  for (const n of [1, 2, 3]) {
    const { result } = await call(ids[`Move ${n}`], {}, "toolkit")
    check(`move from frame ${n} calls that frame`, result?.endsWith(`moved in ${n}`), { ids, result })
  }
  await page.evaluate((id) => { window.previous = window.toolkit[id] }, ids["Move 1"])
  await page.frames()[1].evaluate(() => window.removeMove())
  await page.waitForFunction(() => Object.values(window.toolkit).every((t) => t.parameters.title !== "Move 1"))
  const remaining = await moves()
  check("withdrawing a tool keeps its siblings' aliases", remaining["Move 2"] === ids["Move 2"] && remaining["Move 3"] === ids["Move 3"], remaining)
  await page.frames()[1].evaluate(() => window.offerMove())
  await page.waitForFunction(() => Object.values(window.toolkit).some((t) => t.parameters.title === "Move 1"))
  const old = await page.evaluate(() => window.previous.execute({}).catch((e) => e.message))
  check("a withdrawn tool cannot call its replacement", !Object.values(await moves()).includes(ids["Move 1"]) && /no longer available/.test(old), old)

  // A frame that relists its tools keeps its number, so its refs still act.
  const relisted = await call("browser_click", { element: "Count", target: before })
  check("a frame that relists its tools keeps its refs", /count: 2/.test(relisted.result ?? ""), relisted.result?.slice(0, 200) ?? relisted)
  snap = (await call("browser_snapshot")).result ?? ""

  const stale = ref(1)
  await page.evaluate(() => window.removeFrame?.(1))
  await page.waitForTimeout(300)
  const afterDetach = await moves()
  check("detaching the frame removes its registration", !afterDetach["Move 1"] && afterDetach["Move 2"] === ids["Move 2"], afterDetach)
  snap = (await call("browser_snapshot")).result ?? ""
  const gone = await call("browser_click", { element: "Count", target: stale })
  check("a removed frame leaves the snapshot, and its refs are not in the page", !/Frame 1/.test(snap) && /Frame 2/.test(snap) && /not in the current page/.test(gone.result ?? ""), { snap: snap.slice(0, 300), stale, gone: gone.result?.slice(-200) ?? gone })

  // The click replaces the document before it can send its answer. The same bridge hosts the next page.
  const link = /link "Next document" \[ref=(f\d+e\d+)\]/.exec(snap)?.[1]
  const next = await Promise.race([
    call("browser_click", { target: link }),
    page.waitForTimeout(5000).then(() => ({ error: "click still pending" })),
  ])
  check("a click that navigates a frame answers with the new page", /Frame 4/.test(next.result ?? "") && !/Frame 2/.test(next.result), next.result?.slice(0, 300) ?? next)

  await page.evaluate(() => window.closeFrame?.(2))
  await page.waitForTimeout(300)
  const afterClose = await moves()
  check("only the other toolkit's move remains", Object.keys(afterClose).length === 1 && afterClose["Move 3"] === ids["Move 3"], afterClose)
  snap = (await call("browser_snapshot")).result ?? ""
  check("closing a frame's bridge takes it out of the snapshot", !/Frame [24]/.test(snap), snap.slice(0, 300))

  // A framed page of no origin, as a host frames an app's page: every page tool, called by the
  // frame's refs (f<N>e<M>) through the page's tools, and the frame's own screenshot with no target
  // (page-tools-exercise.mjs, the expectations page-tools-check holds a page to).
  const outer = await browser.newPage()
  outer.on("pageerror", (e) => console.log("page error:", e.message))
  await outer.goto("about:blank")
  await outer.goto("http://localhost:5298/?sandboxed")
  const hostCall = (name, args = {}) =>
    outer.evaluate(([name, args]) => Promise.resolve().then(() => window.pageTools[name].execute(args, {})).catch((e) => `threw ${e?.name}: ${e?.message}`), [name, args])
  for (let i = 0; i < 100 && !/Frame 1/.test(snap); i++) {
    snap = await hostCall("browser_snapshot")
    await outer.waitForTimeout(100)
  }
  // A screenshot has each framed page drawn in its place, as Playwright's, which is of the browser's own pixels.
  const drawn = (args, at) =>
    outer.evaluate(
      async ([args, at]) => {
        const parts = await window.pageTools.browser_take_screenshot.execute(args, {})
        if (!Array.isArray(parts)) return parts
        const img = new Image()
        img.src = `data:${parts[1].source.mimeType};base64,${parts[1].source.value}`
        await img.decode()
        const c = Object.assign(document.createElement("canvas"), { width: img.naturalWidth, height: img.naturalHeight })
        const g = c.getContext("2d")
        g.drawImage(img, 0, 0)
        const r = at === "iframe" ? document.querySelector("iframe").getBoundingClientRect() : { x: 0, y: 0, right: c.width, bottom: c.height }
        const pixel = (x, y) => [...g.getImageData(x, y, 1, 1).data].join(",")
        return { text: parts.filter((p) => p.type === "text").map((p) => p.text), corner: pixel(r.right - 20, r.bottom - 20), start: pixel(r.x + 5, r.y + 5), size: `${c.width}x${c.height}` }
      },
      [args, at]
    )
  const [corner, start] = ["0,128,0,255", "250,240,200,255"]
  const whole = await drawn({}, "iframe")
  check("a screenshot of the page has the framed page drawn in it", whole.corner === corner && whole.start === start, whole)
  const iframeRef = /- iframe \[ref=(e\d+)\]/.exec(snap)?.[1]
  const alone = await drawn({ element: "the frame", target: iframeRef })
  check("and one of its iframe is the framed page", alone.corner === corner && alone.start === start, alone)
  const heading = /heading "Frame 1"[^\n]*\[ref=(f\d+e\d+)\]/.exec(snap)?.[1]
  const onPage = await drawn({ element: "the heading", target: heading })
  check("an element with no background of its own is drawn on what is behind it", onPage.start === start, onPage)
  await outer.evaluate(() => {
    const other = document.createElement("iframe")
    other.id = "other"
    other.sandbox = ""
    other.srcdoc = "<p>no tools here</p>"
    document.body.append(other)
    return new Promise((ok) => (other.onload = ok))
  })
  const partial = await drawn({}, "iframe")
  check("a framed page that offers no tools is said to be missing, not left as if it were empty", partial.text?.some((t) => /1 framed page .*not drawn/.test(t)) && !whole.text?.some((t) => /not drawn/.test(t)), partial.text)
  await outer.evaluate(() => document.getElementById("other").remove())

  // What the page can read it draws itself: a frame of its own origin, but for the frame's private parts and the
  // framed pages in it that can't be read; and an element where it is, not moved by its own transform.
  await outer.evaluate(() => {
    const own = document.createElement("iframe")
    own.id = "own"
    own.style.cssText = "width:200px;height:100px;border:0"
    own.srcdoc = `<body style="margin:0;height:100px;background:rgb(0,0,255)"><div data-harness-ui-private style="position:fixed;right:0;bottom:0;width:60px;height:60px;background:rgb(255,0,0)"></div>`
    const moved = document.createElement("button")
    moved.id = "moved"
    moved.textContent = "Moved"
    moved.style.cssText = "display:block;border:0;width:200px;height:100px;transform:translate(60px,40px);background:linear-gradient(rgb(0,128,0),rgb(0,128,0)) bottom right / 40px 40px no-repeat rgb(250,240,200)"
    document.body.prepend(own, moved)
    return new Promise((ok) => (own.onload = ok))
  })
  const again = await hostCall("browser_snapshot")
  const movedRef = /button "Moved" \[ref=(e\d+)\]/.exec(again)?.[1]
  const moved = await drawn({ element: "the moved one", target: movedRef })
  check("an element moved by a transform is drawn whole, in its place", moved.corner === corner && moved.start === start, moved)
  await outer.evaluate(() => (document.getElementById("moved").style.transform = "rotate(30deg) scale(0.5)"))
  const turned = await drawn({ element: "the turned one", target: movedRef })
  check("one shrunk and turned is drawn whole, as it is laid out", turned.corner === corner && turned.start === start && turned.size === "200x100", turned)
  await outer.evaluate(() => Object.assign(document.getElementById("moved").style, { transform: "", zoom: "1.5" }))
  const zoomed = await drawn({ element: "the zoomed one", target: movedRef })
  check("and one with a zoom of its own", zoomed.corner === corner && zoomed.start === start && zoomed.size === "200x100", zoomed)
  const ownRef = await outer.evaluate((yaml) => /- iframe \[ref=(e\d+)\]/.exec(yaml)?.[1], again) // the first
  const ownShot = await drawn({ element: "the page's own frame", target: ownRef })
  check("a frame of the page's origin is drawn, without its private parts", ownShot.start === "0,0,255,255" && ownShot.corner === "0,0,255,255", ownShot)
  await outer.evaluate(() => {
    const inner = document.createElement("iframe")
    inner.sandbox = ""
    inner.srcdoc = "<p>no tools here</p>"
    document.getElementById("own").contentDocument.body.append(inner)
    return new Promise((ok) => (inner.onload = ok))
  })
  // Below what the top window shows of its own page, though in view in the frame that holds it.
  await outer.evaluate(() => {
    const { contentDocument: doc, contentWindow: win } = document.getElementById("own")
    doc.body.style.height = "3000px"
    Object.assign(doc.querySelector("iframe").style, { position: "absolute", top: "2500px" })
    win.scrollTo(0, 0)
  })
  const nested = await drawn({})
  check("a framed page in it that can't be read is said to be missing", nested.text?.some((t) => /1 framed page .*not drawn/.test(t)), nested.text)
  await outer.evaluate(() => (document.getElementById("own").remove(), document.getElementById("moved").remove()))

  const shoot = (args) =>
    outer.evaluate(
      (args) =>
        window.frameCall(1, "browser_take_screenshot", args).then(
          (r) => (r.isError ? r.content?.[0]?.text : r.content.map((b) => (b.type === "image" ? { type: "image", source: { value: b.data, mimeType: b.mimeType } } : b))),
          (e) => `threw ${e?.name}: ${e?.message}`
        ),
      args
    )
  const framed = await exercise(outer.frames()[1], hostCall, shoot)
  check("the framed page has no origin", framed.origin === "null", framed.origin)
  // browser_press_key takes no target: it presses on the page's focused element, which here is the
  // iframe, so the frame never gets the key (an ordinary frame neither). Playwright's keyboard
  // reaches the focused frame; sending the key on to it is a rule of our own, to be decided first.
  const skips = {
    browser_press_key: {
      reason: "the page presses on the iframe, not in the frame it focuses: any framed page, not one of no origin",
      // That case: the tool answers, no key reaches the framed field, and Playwright's own press does.
      known: (r) => r?.answer === true && Array.isArray(r.events) && r.events.length === 0 && r.playwright?.length > 0,
    },
  }
  failed += report("a framed page of no origin", framed, skips)
  // The skip excuses that case only: any other press_key result fails (here, one that didn't answer).
  const other = { ...framed, browser_press_key: { ...framed.browser_press_key, answer: "threw Error: x" } }
  const counted = report("(another press_key result)", other, skips, () => {})
  check("the press_key skip excuses only its known case", counted === 1, counted)
  await outer.close()
} finally {
  await browser.close()
  await vite.close()
}
console.log(failed ? `${failed} failed` : "all passed")
process.exit(failed ? 1 : 0)
