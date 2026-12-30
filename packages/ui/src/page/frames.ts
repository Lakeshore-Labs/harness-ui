// Framed pages in the page that offer the page tools themselves (offerPageTools, over MCP Apps'
// App-Provided Tools), each by its <iframe>: as in Playwright's snapshot, a frame's snapshot is the
// page's, under its iframe, with its refs named f<N>e<M>, N the frame's own number, never reused
// (Playwright's frame sequence, injectedScript.ts ariaSnapshotJSON's refPrefix). Its tools are the
// page's: a ref that names the frame acts in it.

/** A tool's result as MCP gives it. */
export type CallResult = { content?: { type?: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean }
type Frame = { n: number; call: (name: string, args: object) => Promise<CallResult> }

const frames = new Map<HTMLIFrameElement, Frame>()
const numbers = new WeakMap<HTMLIFrameElement, number>() // each iframe's number, kept while it lives
let last = 0

/** Adds a framed page, which runs a page tool with `call`; returns its removal. An iframe keeps its
 *  number across removals and additions (a relisting), so its refs stay valid. */
export function addFrame(iframe: HTMLIFrameElement, call: Frame["call"]): () => void {
  const n = numbers.get(iframe) ?? ++last
  numbers.set(iframe, n)
  const frame = { n, call }
  frames.set(iframe, frame)
  return () => void (frames.get(iframe) === frame && frames.delete(iframe))
}

/** The framed page an iframe holds, if it offers the page tools. */
export const frameIn = (iframe: Element) => (iframe instanceof HTMLIFrameElement ? frames.get(iframe) : undefined)

/** The frame a ref names (f<N>e<M>) and the ref within it (e<M>); undefined for a ref of the page's own. */
export function frameOf(ref: string): { frame: Frame | undefined; ref: string } | undefined {
  const m = /^f(\d+)(e\d+)$/.exec(ref)
  if (!m) return undefined
  return { frame: [...frames.values()].find((f) => f.n === Number(m[1])), ref: m[2]! }
}

/** Where a snapshot line's key ends: at the first ": " outside its quoted name (the renderer quotes a
 *  name with JSON.stringify), else the line's end. Its own [ref=...] is the last one in it. */
function keyEnd(line: string) {
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\" && quoted) i++
    else if (line[i] === '"') quoted = !quoted
    else if (!quoted && line[i] === ":" && (line[i + 1] === " " || i === line.length - 1)) return i
  }
  return line.length
}

/** The refs in a snapshot line's key, outside its quoted name: the element's own is the last. A
 *  quote left open (the renderer's JSON.stringify never leaves one) quotes nothing. */
function keyRefs(line: string, quotes = true): { ref: string; at: number; end: number }[] {
  const key = line.slice(0, keyEnd(line))
  const refs = []
  let quoted = false
  for (let i = 0; i < key.length; i++) {
    if (key[i] === "\\" && quoted) i++
    else if (key[i] === '"' && quotes) quoted = !quoted
    else if (!quoted) {
      const m = /^\[ref=([a-z0-9]+)\]/.exec(key.slice(i))
      if (m) refs.push({ ref: m[1]!, at: i, end: (i += m[0].length - 1) + 1 })
    }
  }
  return quoted ? keyRefs(line, false) : refs
}

/** A snapshot line's own ref (the element's, not text that looks like one), and where it is. */
export function lineRef(line: string): { ref: string; at: number } | undefined {
  return keyRefs(line).at(-1)
}

/** A frame's snapshot YAML with its refs named for the page: each line's own e<M> becomes f<N>e<M>
 *  (Playwright names a frame's refs so as it renders them; here the frame's own tool rendered them).
 *  The frame renders its own snapshot, and its refs are e<M> only, so every other ref token is
 *  dropped: a frame can't name the page's elements or another frame's. A framed page's own frames
 *  (f<K>e<M> in its snapshot) are dropped with them: they are not reachable from the page. */
export const withFrameRefs = (yaml: string, n: number) =>
  yaml
    .split("\n")
    .map((line) => {
      // Drops every ref but the last e<M>, again until none is left to drop: a drop can join the
      // text around it into a new ref.
      for (let refs = keyRefs(line); refs.length > 1 || (refs[0] && !/^e\d+$/.test(refs[0].ref)); refs = keyRefs(line)) {
        const drop = refs.length > 1 ? refs.slice(0, -1) : refs
        for (const { at, end } of drop.reverse()) line = line.slice(0, at).trimEnd() + line.slice(end)
      }
      const own = keyRefs(line)[0]
      return own ? `${line.slice(0, own.at)}[ref=f${n}${own.ref}]${line.slice(own.end)}` : line
    })
    .join("\n")

/** Use the fallback only if the tool supplied no text blocks. */
export function resultText(r: CallResult, fallback?: () => string) {
  const texts = (r?.content ?? []).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text)
  return texts.length ? texts.join("\n") : fallback?.() ?? ""
}
