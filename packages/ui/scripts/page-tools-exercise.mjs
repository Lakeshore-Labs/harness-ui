// Every page tool (pageTools in src/page/tools.tsx) called once, as the agent calls it, by the refs of
// its own snapshot, and its effect read from the document it acts on. Shared by page-tools-check
// (an ordinary page and a page of no origin) and frame-tools-check (a framed page of no origin, by
// its f<N>e<M> refs), so each is held to the same expectations. Not a check of its own.
//   doc:   the Playwright Page or Frame whose document the tools act on
//   call:  (name, args) => the tool's answer, as pageTools gives it, or "threw <name>: <message>"
//   shoot: (args) => a screenshot with no target, as [text part, image part]; call by default

/** The tools, one result per tool: what each did to the page, to compare with `expected`. */
export async function exercise(doc, call, shoot = (args) => call("browser_take_screenshot", args)) {
  await doc.evaluate(() => {
    document.body.style.margin = "0"
    scrollTo(0, 0)
    document.body.innerHTML = `<button style="width:200px;height:100px;border:0;background:rgb(255,0,0)">Box</button><input type="number" aria-label="Amount"><input aria-label="Name"><select aria-label="Size"><option value="s">Small</option><option value="l">Large</option></select><div role="button" tabindex="0" aria-label="Hover target" style="width:50px;height:20px">H</div><div style="position:absolute;top:1000px;width:100%;height:50px;background:rgb(0,0,255)"></div><div style="height:3000px"></div>`
    window.exerciseLog?.abort()
    const { signal } = (window.exerciseLog = new AbortController())
    window.events = []
    const types = ["click", "dblclick", "input", "change", "pointerover", "pointerenter", "mouseover", "mouseenter", "mousemove", "keydown", "keyup"]
    for (const t of types)
      document.addEventListener(
        t,
        (e) => {
          const label = e.target.getAttribute?.("aria-label") ?? e.target.textContent
          window.events.push(`${t} ${label} ${e.constructor.name}${e.key ? ` ${e.key} ${e.code}${e.shiftKey ? " shift" : ""}` : ""}`)
        },
        { capture: true, signal }
      )
  })
  const events = () => doc.evaluate(() => window.events.splice(0))
  const state = (r) => typeof r === "string" && /- Page Snapshot:\n```yaml\n/.test(r)
  const out = { origin: await doc.evaluate(() => origin) }

  const snap = await call("browser_snapshot")
  const ref = (line) => (typeof snap === "string" ? new RegExp(`${line} \\[ref=((?:f\\d+)?e\\d+)\\]`).exec(snap)?.[1] : undefined)
  const refs = { box: ref('button "Box"'), amount: ref('spinbutton "Amount"'), name: ref('textbox "Name"'), size: ref('combobox "Size"'), hover: ref('button "Hover target"') }
  out.browser_snapshot = Object.values(refs).every(Boolean) ? "all refs" : snap
  if (!refs.box) return out

  const click = await call("browser_click", { element: "Box", target: refs.box })
  out.browser_click = { answer: state(click) || click, events: (await events()).filter((e) => /^(dbl)?click /.test(e)) }

  const amount = await call("browser_type", { element: "Amount", target: refs.amount, text: " 5" })
  const name = await call("browser_type", { element: "Name", target: refs.name, text: "hi" })
  out.browser_type = {
    answer: (state(amount) && state(name)) || [amount, name],
    values: await doc.evaluate(() => [...document.querySelectorAll("input")].map((i) => i.value)),
    events: (await events()).filter((e) => /^(input|change) /.test(e)),
  }

  const select = await call("browser_select_option", { element: "Size", target: refs.size, values: ["Large"] })
  out.browser_select_option = { answer: state(select) || select, value: await doc.evaluate(() => document.querySelector("select").value), events: (await events()).filter((e) => /^(input|change) /.test(e)) }

  const hover = await call("browser_hover", { element: "Hover target", target: refs.hover })
  out.browser_hover = { answer: state(hover) || hover, events: (await events()).filter((e) => / Hover target /.test(e)) }

  await doc.evaluate(() => document.querySelector("[aria-label=Name]").focus())
  await events()
  const key = await call("browser_press_key", { key: "Shift+a" })
  const ours = await events()
  // Playwright's own keyboard.press on the same field, as page-tools-check's keys checks compare.
  await doc.evaluate(() => document.querySelector("[aria-label=Name]").focus())
  await events()
  await ("keyboard" in doc ? doc : doc.page()).keyboard.press("Shift+a")
  // Key events only, as those checks listen for: Playwright's real key also types the character, a synthetic one does not (act.ts).
  const keys = (all) => all.filter((e) => /^key(down|up) /.test(e))
  out.browser_press_key = { answer: state(key) || key, events: keys(ours), playwright: keys(await events()) }

  // The images, read in the document: their label, type, size and one pixel.
  const image = (parts) =>
    Array.isArray(parts) && parts[1]?.type === "image"
      ? doc.evaluate(async ([text, mimeType, value]) => {
          const img = new Image()
          img.src = `data:${mimeType};base64,${value}`
          await img.decode()
          const c = document.createElement("canvas")
          ;[c.width, c.height] = [img.naturalWidth, img.naturalHeight]
          const g = c.getContext("2d")
          g.drawImage(img, 0, 0)
          const [r, gr, b] = g.getImageData(10, 10, 1, 1).data
          const red = r > 240 && gr < 20 && b < 20 // JPEG: near red
          const magic = { "/9j/": "image/jpeg", iVBO: "image/png" }[value.slice(0, 4)]
          return { text, mimeType, magic, size: `${img.naturalWidth}x${img.naturalHeight}`, pixel: red ? "red" : `${r},${gr},${b}` }
        }, [parts[0].text, parts[1].source.mimeType, parts[1].source.value])
      : parts
  const element = await image(await call("browser_take_screenshot", { element: "the box", target: refs.box, type: "jpeg" }))
  await doc.evaluate(() => scrollTo(0, 1000))
  const viewport = await image(await shoot({}))
  const full = await image(await shoot({ fullPage: true }))
  const [win, page] = await doc.evaluate(() => [`${innerWidth}x${innerHeight}`, `${document.documentElement.scrollWidth}x${document.documentElement.scrollHeight}`])
  // An answer that is not an image (an error's text) is kept whole, beside the size it should have had.
  const sized = (img, size) => (img && typeof img === "object" && !Array.isArray(img) ? { ...img, ...size } : { answer: img, ...size })
  out.browser_take_screenshot = { element, viewport: sized(viewport, { window: win }), full: sized(full, { page }) }
  return out
}

/** What every tool should have done; `got` gives the sizes, which depend on the window. */
export const expected = (got) => ({
  origin: got.origin,
  browser_snapshot: "all refs",
  browser_click: { answer: true, events: ["click Box PointerEvent"] },
  browser_type: { answer: true, values: ["5", "hi"], events: ["input Amount InputEvent", "change Amount Event", "input Name InputEvent", "change Name Event"] },
  browser_select_option: { answer: true, value: "l", events: ["input Size Event", "change Size Event"] },
  browser_hover: { answer: true, events: ["pointerover Hover target PointerEvent", "pointerenter Hover target PointerEvent", "mouseover Hover target MouseEvent", "mouseenter Hover target MouseEvent", "mousemove Hover target MouseEvent"] },
  // The events of Playwright's own keyboard.press("Shift+a") on the same field, which must reach it.
  browser_press_key: (({ playwright } = {}) => {
    const theirs = playwright?.length ? playwright : "Playwright's press reaching the field"
    return { answer: true, events: theirs, playwright: theirs }
  })(got.browser_press_key),
  browser_take_screenshot: {
    element: { text: "Screenshot of the box", mimeType: "image/jpeg", magic: "image/jpeg", size: "200x100", pixel: "red" },
    viewport: { text: "Screenshot of viewport", mimeType: "image/png", magic: "image/png", size: got.browser_take_screenshot?.viewport?.window, pixel: "0,0,255", window: got.browser_take_screenshot?.viewport?.window },
    full: { text: "Screenshot of full page", mimeType: "image/png", magic: "image/png", size: got.browser_take_screenshot?.full?.page, pixel: "red", page: got.browser_take_screenshot?.full?.page },
  },
})

/** Prints a PASS or FAIL line per tool; the number that failed. `skip` names tools known broken
 *  here, each with its reason and `known`, which tells the known result: that one is reported, not
 *  counted; any other mismatch fails. */
export function report(where, got, skip = {}, log = console.log) {
  const want = expected(got)
  let failed = 0
  for (const tool of Object.keys(want).filter((k) => k !== "origin")) {
    const ok = JSON.stringify(got[tool]) === JSON.stringify(want[tool])
    const skipped = !ok && skip[tool]?.known(got[tool])
    if (!ok && !skipped) failed++
    log(`${ok ? "PASS" : skipped ? "SKIP" : "FAIL"} ${where}: ${tool}${skipped ? ` (${skip[tool].reason})` : ""}\n     got ${JSON.stringify(got[tool])?.slice(0, 600)}${ok ? "" : `\n     expected ${JSON.stringify(want[tool])}`}`)
  }
  return failed
}
