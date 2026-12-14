// What else the orb may be drawn as, beside the glass sphere (orb.tsx's Glass), as the host chooses. Each shows
// the orb's state in its tints, as the glass does (.eye.<state> in orb.css), answers
// the pointer as it comes near, and is still where motion is reduced.
//
// The particle forms draw on one canvas each, with a glow drawn once per colour and added on, not a filter, which a
// page would redraw every frame. They draw every frame only while the agent is doing something or the pointer is
// near, about 20 a second otherwise, and none while the orb is hidden. Rings is CSS's, run by the compositor.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type CSSProperties,
  type RefObject,
} from "react"
import { animate } from "motion"

export type State = "idle" | "listening" | "busy" | "attention" | "speaking"

const preference = matchMedia("(prefers-reduced-motion: reduce)")
const onPreference = (changed: () => void) => {
  preference.addEventListener("change", changed)
  return () => preference.removeEventListener("change", changed)
}
export const useReducedMotion = () =>
  useSyncExternalStore(onPreference, () => preference.matches)

/** What a shape is drawn with; a host's own shape takes the same. Its root carries the classes `eye` and the state,
 * as these do, for the orb's sizing and the state's tints (orb.css). */
export type FormProps = { state: State; size: number }

export const clamp = (v: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, v))

// The pointer, as the page last saw it, read by every form: one listener for all of them.
const pointer = { x: -1e5, y: -1e5, at: -1e5 }
const watchers = new Set<() => void>()
const onMove = (e: PointerEvent) => {
  pointer.x = e.clientX
  pointer.y = e.clientY
  pointer.at = performance.now()
  watchers.forEach((f) => f())
}
/** Follows the pointer, calling moved as it moves. */
function watchPointer(moved: () => void) {
  if (!watchers.size) addEventListener("pointermove", onMove, { passive: true })
  watchers.add(moved)
  return () => {
    watchers.delete(moved)
    if (!watchers.size) removeEventListener("pointermove", onMove)
  }
}

/** The pointer's place from root's centre, a fraction of the screen, as CSS's --lx and --ly on root, once a frame
 * while it moves; the CSS eases toward it. */
export function useLean(root: RefObject<HTMLElement | null>, reduced: boolean) {
  useEffect(() => {
    if (reduced) return
    let frame = 0
    const lean = () => {
      frame = 0
      const el = root.current
      if (!el) return
      const r = el.getBoundingClientRect()
      el.style.setProperty(
        "--lx",
        clamp(
          (pointer.x - (r.left + r.width / 2)) / innerWidth,
          -0.5,
          0.5
        ).toFixed(3)
      )
      el.style.setProperty(
        "--ly",
        clamp(
          (pointer.y - (r.top + r.height / 2)) / innerHeight,
          -0.5,
          0.5
        ).toFixed(3)
      )
    }
    const stop = watchPointer(() => (frame ||= requestAnimationFrame(lean)))
    return () => {
      cancelAnimationFrame(frame)
      stop()
    }
  }, [root, reduced])
}

/** The speed of root's turning CSS animations (orb-turn), eased to rate over a second: the compositor runs them, and
 * a rate changes their speed without a jump in where they are. */
export function useTurnRate(
  root: RefObject<HTMLElement | null>,
  rate: number,
  reduced: boolean
) {
  const at = useRef(1)
  useEffect(() => {
    if (reduced) return
    const loops = () =>
      root.current
        ?.getAnimations({ subtree: true })
        .filter(
          (a) => a instanceof CSSAnimation && a.animationName === "orb-turn"
        ) ?? []
    const change = animate(at.current, rate, {
      duration: 1,
      ease: "easeOut",
      onUpdate: (v) => {
        at.current = v
        loops().forEach((a) => (a.playbackRate = v))
      },
    })
    return () => change.stop()
  }, [root, rate, reduced])
}

// ---------- the canvas forms' engine ----------

type RGB = [number, number, number]
const rgba = ([r, g, b]: RGB, a: number) => `rgba(${r},${g},${b},${a})`

// A colour as CSS has it, in any form, as numbers: drawn on one pixel and read back.
let probe: CanvasRenderingContext2D | undefined
function rgbOf(el: HTMLElement, name: string): RGB {
  el.style.color = `var(${name})`
  const css = getComputedStyle(el).color
  el.style.color = ""
  probe ??= document
    .createElement("canvas")
    .getContext("2d", { willReadFrequently: true })!
  probe.clearRect(0, 0, 1, 1)
  probe.fillStyle = css
  probe.fillRect(0, 0, 1, 1)
  const [r, g, b] = probe.getImageData(0, 0, 1, 1).data
  return [r, g, b]
}

// A soft round glow in a colour, white at its heart, drawn once and kept.
const glows = new Map<string, HTMLCanvasElement>()
function glowOf(c: RGB) {
  const key = c.join()
  let sprite = glows.get(key)
  if (sprite) return sprite
  sprite = document.createElement("canvas")
  sprite.width = sprite.height = 64
  const ctx = sprite.getContext("2d")!
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32)
  g.addColorStop(0, "rgba(255,255,255,1)")
  g.addColorStop(0.16, rgba(c, 1))
  g.addColorStop(0.42, rgba(c, 0.28))
  g.addColorStop(1, rgba(c, 0))
  ctx.fillStyle = g
  ctx.fillRect(0, 0, 64, 64)
  glows.set(key, sprite)
  return sprite
}

type Tint = {
  /** Whether the page behind is light, where added light would wash out: the forms are painted over it instead. */
  light: boolean
  a: RGB
  b: RGB
  c: RGB
  glowA: HTMLCanvasElement
  glowB: HTMLCanvasElement
  glowC: HTMLCanvasElement
}
type Frame = {
  ctx: CanvasRenderingContext2D
  /** Seconds: since the form was first drawn, and since its last frame. */
  t: number
  dt: number
  /** The pointer from the centre in the form's radii, eased, and how near it is: 1 within one and a half radii, 0
   * from four. */
  p: { x: number; y: number; near: number }
  tint: Tint
}

/** The tints the canvas's state class sets, and whether the page behind is light. */
function tintOf(el: HTMLElement): Tint {
  const [a, b, c, [r, g, bl]] = [
    "--tint-a",
    "--tint-b",
    "--tint-c",
    "--background",
  ].map((n) => rgbOf(el, n))
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * bl > 140
  return {
    light,
    a,
    b,
    c,
    glowA: glowOf(a),
    glowB: glowOf(b),
    glowC: glowOf(c),
  }
}

/** A form drawn on a canvas: draw is given a context in the form's units, -100 to 100 across, and the frame. */
function CanvasForm({
  state,
  size,
  draw,
}: FormProps & { draw: (f: Frame) => void }) {
  const reduced = useReducedMotion()
  const canvas = useRef<HTMLCanvasElement>(null)
  const latest = useRef(draw)
  const shownState = useRef(state)
  const tint = useRef<Tint>(null)
  useLayoutEffect(() => {
    latest.current = draw
    shownState.current = state
  })
  // The state's tints, read as its class sets them; the frames read them again now and then, for a theme changed.
  useLayoutEffect(() => {
    tint.current = tintOf(canvas.current!)
  }, [state])
  useEffect(() => {
    const el = canvas.current!,
      ctx = el.getContext("2d")!
    const start = performance.now()
    const p = { x: 0, y: 0, near: 0 }
    let frame = 0,
      rest = 0,
      last = start,
      tinted = start,
      drawn = "",
      shown = true,
      box: DOMRect | undefined
    const nearness = (r: DOMRect) =>
      clamp(
        1 -
          (Math.hypot(
            pointer.x - (r.left + r.width / 2),
            pointer.y - (r.top + r.height / 2)
          ) /
            (r.width / 2) -
            1.5) /
            2.5,
        0,
        1
      )
    // The next frame: the screen's next, while busy; at rest, about 20 a second; where motion is reduced, a look four
    // times a second for a new state or theme, drawn only when one came.
    const next = (busy: boolean) => {
      if (!shown) return
      if (busy && !reduced) frame = requestAnimationFrame(tick)
      else
        rest = window.setTimeout(
          () => (frame = requestAnimationFrame(tick)),
          reduced ? 250 : 50
        )
    }
    // The pointer coming near wakes a resting form at once.
    const stop = watchPointer(() => {
      if (reduced || !rest || !box || !nearness(box)) return
      clearTimeout(rest)
      rest = 0
      frame ||= requestAnimationFrame(tick)
    })
    const tick = (now: number) => {
      frame = rest = 0
      if (!shown) return
      const r = (box = el.getBoundingClientRect())
      if (!r.width) return next(false)
      const half = r.width / 2
      // Where motion is reduced, the form neither follows the pointer nor moves on: its settled frame is drawn once
      // for each state, theme and size.
      const tx = reduced ? 0 : (pointer.x - (r.left + half)) / half,
        ty = reduced ? 0 : (pointer.y - (r.top + half)) / half
      const near = reduced ? 0 : nearness(r)
      next(
        shownState.current !== "idle" ||
          now - start < 2500 ||
          near > 0 ||
          p.near > 0.01
      )
      if (reduced || now - tinted > 2000) {
        tint.current = tintOf(el)
        tinted = now
      }
      if (reduced) {
        const look = `${shownState.current} ${r.width} ${JSON.stringify(tint.current)}`
        if (look === drawn) return
        drawn = look
      }
      // Where motion is reduced, the one frame is the settled one. A frame's time is when the frame began, which can
      // be before the start read as the form mounted: a step is never less than none.
      const dt = reduced ? 1 : clamp((now - last) / 1000, 0, 0.1)
      last = now
      const k = 1 - Math.exp(-dt * 7)
      p.x += (clamp(tx, -2, 2) - p.x) * k
      p.y += (clamp(ty, -2, 2) - p.y) * k
      p.near += (near - p.near) * k
      const w = Math.round(r.width * Math.min(2, devicePixelRatio))
      if (el.width !== w) el.width = el.height = w
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, w, w)
      ctx.setTransform(w / 200, 0, 0, w / 200, w / 2, w / 2)
      ctx.globalCompositeOperation = tint.current!.light
        ? "source-over"
        : "lighter"
      ctx.globalAlpha = 1
      latest.current({
        ctx,
        t: reduced ? 3 : (now - start) / 1000,
        dt,
        p,
        tint: tint.current!,
      })
    }
    // None while the orb is hidden: behind a dialog, or scrolled away.
    const seen = new IntersectionObserver(([e]) => {
      shown = e.isIntersecting
      if (shown && !frame && !rest) frame = requestAnimationFrame(tick)
    })
    seen.observe(el)
    frame = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(rest)
      seen.disconnect()
      stop()
    }
  }, [reduced])
  return (
    <div
      className={`eye form-canvas ${state}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <canvas ref={canvas} />
    </div>
  )
}

/** Moves the state's numbers, m, toward a new state's, to, over about a second, a frame at a time. */
function ease<T extends Record<string, number>>(m: T, to: T, dt: number) {
  const k = 1 - Math.exp(-dt * 3)
  for (const key in to)
    (m as Record<string, number>)[key] += (to[key] - m[key]) * k
}

// ---------- swarm ----------

// Points spread evenly over a sphere, by the golden angle (a Fibonacci sphere).
const POINTS = 180
const sphere = Array.from({ length: POINTS }, (_, i) => {
  const y = 1 - (2 * (i + 0.5)) / POINTS,
    r = Math.sqrt(1 - y * y),
    a = i * 2.399963
  return [Math.cos(a) * r, y, Math.sin(a) * r] as const
})
// Its turn in radians a second, how far it spreads, how much each point shakes, the height of the wave down it.
const SWARM: Record<
  State,
  { turn: number; spread: number; jitter: number; wave: number }
> = {
  idle: { turn: 0.22, spread: 1, jitter: 0, wave: 0.03 },
  listening: { turn: 0.5, spread: 1.04, jitter: 0, wave: 0.07 },
  busy: { turn: 1.5, spread: 1.1, jitter: 0.04, wave: 0 },
  attention: { turn: 0.35, spread: 1.06, jitter: 0, wave: 0.05 },
  speaking: { turn: 0.7, spread: 1.05, jitter: 0, wave: 0.16 },
}

/** Points of light on a turning sphere that leans toward the pointer and parts round it; they spread and shake as
 * the agent works, and carry a wave as it speaks. The nearer a point, the larger and brighter. */
export function Swarm({ state, size }: FormProps) {
  const m = useRef({ ...SWARM[state] })
  const angle = useRef(0)
  return (
    <CanvasForm
      state={state}
      size={size}
      draw={({ ctx, t, dt, p, tint }) => {
        const s = m.current
        ease(s, SWARM[state], dt)
        angle.current += dt * s.turn
        const ay = angle.current + p.x * 0.5,
          ax = 0.35 + p.y * 0.5
        const [ca, sa, cx, sx] = [
          Math.cos(ay),
          Math.sin(ay),
          Math.cos(ax),
          Math.sin(ax),
        ]
        // The pointer in the sphere's radii, 78 of the form's 100.
        const qx = p.x / 0.78,
          qy = p.y / 0.78
        for (let i = 0; i < POINTS; i++) {
          const [px, py, pz] = sphere[i]
          const x = px * ca - pz * sa,
            z1 = px * sa + pz * ca,
            y = py * cx - z1 * sx,
            z = py * sx + z1 * cx
          const k =
            s.spread * (1 + s.wave * Math.sin(t * 6 - py * 7)) +
            (s.jitter ? (Math.random() - 0.5) * s.jitter : 0)
          // Pushed away from the pointer.
          const dx = x * k - qx,
            dy = y * k - qy,
            f = 1 + p.near * 0.55 * Math.exp(-(dx * dx + dy * dy) / 0.08)
          const depth = (z + 1) / 2,
            d = 3 + depth * 10
          ctx.globalAlpha = 0.12 + depth * 0.88
          ctx.drawImage(
            i % 3 ? tint.glowA : tint.glowB,
            (qx + dx * f) * 78 - d / 2,
            (qy + dy * f) * 78 - d / 2,
            d,
            d
          )
        }
      }}
    />
  )
}

// ---------- ripple ----------

const GRID = 15
const HALF = (GRID - 1) / 2
// The cells of a grid that lie inside the circle, each with its distance from the centre in cells.
const cells = Array.from({ length: GRID * GRID }, (_, i) => {
  const x = (i % GRID) - HALF,
    y = Math.floor(i / GRID) - HALF
  return {
    x: x * 12.5,
    y: y * 12.5,
    row: y + HALF,
    d: Math.hypot(x, y),
    random: Math.random() * GRID,
  }
})
  .filter((c) => c.d <= HALF + 0.4)
  .map((c) => ({ ...c, band: c.d < 3 ? "c" : c.d < 5.5 ? "a" : "b" }) as const)
  // By band, so each band's colour is set once a frame.
  .toSorted((a, b) => a.band.localeCompare(b.band))
// Where its waves start, the time between neighbours in ms, how high a cell rises, and how long a wave takes in ms.
const RIPPLE: Record<
  State,
  {
    from: "center" | "top" | "random"
    gap: number
    peak: number
    period: number
  }
> = {
  idle: { from: "center", gap: 110, peak: 1.6, period: 1800 },
  listening: { from: "center", gap: 70, peak: 2, period: 1200 },
  busy: { from: "random", gap: 60, peak: 1.9, period: 700 },
  attention: { from: "top", gap: 70, peak: 1.9, period: 1300 },
  speaking: { from: "center", gap: 45, peak: 2.4, period: 800 },
}

/** A grid of lights inside a circle: waves run out from its centre, faster and higher
 * as the agent listens or speaks, scattered as it works, from the top as it waits on the person; the cells under the
 * pointer swell like a lens. */
export function Ripple({ state, size }: FormProps) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the eased values only, without where waves start
  const { from: _, ...first } = RIPPLE[state]
  const m = useRef(first)
  return (
    <CanvasForm
      state={state}
      size={size}
      draw={({ ctx, t, dt, p, tint }) => {
        const { from, ...to } = RIPPLE[state]
        const s = m.current
        ease(s, to, dt)
        const ms = t * 1000
        let band: "a" | "b" | "c" | "" = ""
        for (const c of cells) {
          const delay =
            (from === "center" ? c.d : from === "top" ? c.row : c.random) *
            s.gap
          const wave =
              0.5 - 0.5 * Math.cos((2 * Math.PI * (ms - delay)) / s.period),
            v = wave * wave
          const dx = c.x / 100 - p.x,
            dy = c.y / 100 - p.y
          const lens = 1 + 1.6 * p.near * Math.exp(-(dx * dx + dy * dy) / 0.05)
          const r = 2.4 * (1 + (s.peak - 1) * v) * lens
          if (c.band !== band) {
            band = c.band
            ctx.fillStyle = rgba(tint[band], 1)
          }
          ctx.globalAlpha = 0.28 + 0.6 * v
          ctx.beginPath()
          ctx.arc(c.x, c.y, r, 0, 2 * Math.PI)
          ctx.fill()
          if (v > 0.4) {
            const d = r * 5
            ctx.globalAlpha = (v - 0.4) * 1.2
            ctx.drawImage(
              band === "c"
                ? tint.glowC
                : band === "a"
                  ? tint.glowA
                  : tint.glowB,
              c.x - d / 2,
              c.y - d / 2,
              d,
              d
            )
          }
        }
      }}
    />
  )
}

// ---------- stars ----------

const STARS = 48
// How fast the stars drift, how far apart two may be and still be joined, and how strongly they pulse.
const CONSTELLATION: Record<
  State,
  { drift: number; reach: number; pulse: number }
> = {
  idle: { drift: 1, reach: 0.3, pulse: 0 },
  listening: { drift: 1.6, reach: 0.34, pulse: 0.02 },
  busy: { drift: 5, reach: 0.26, pulse: 0 },
  attention: { drift: 0.8, reach: 0.42, pulse: 0.03 },
  speaking: { drift: 1.8, reach: 0.34, pulse: 0.08 },
}
// Stars at random in the circle, each drifting its own way.
const scatter = () =>
  Array.from({ length: STARS }, (_, i) => {
    const a = Math.random() * 2 * Math.PI,
      r = Math.sqrt(Math.random()) * 0.82,
      v = Math.random() * 2 * Math.PI
    return {
      x: Math.cos(a) * r,
      y: Math.sin(a) * r,
      vx: Math.cos(v) * 0.06,
      vy: Math.sin(v) * 0.06,
      size: 4 + (i % 4) * 2.2,
    }
  })

/** Stars drifting inside the circle, joined by lines that fade with their distance, and drawn to the pointer, which
 * joins the stars round it; they race as the agent works and pulse as it speaks. */
export function Stars({ state, size }: FormProps) {
  const m = useRef({ ...CONSTELLATION[state] })
  const stars = useRef(scatter())
  return (
    <CanvasForm
      state={state}
      size={size}
      draw={({ ctx, t, dt, p, tint }) => {
        const s = m.current
        ease(s, CONSTELLATION[state], dt)
        const field = stars.current
        const k = 90 * (1 + s.pulse * Math.sin(t * 7))
        for (const star of field) {
          star.x += star.vx * dt * s.drift
          star.y += star.vy * dt * s.drift
          const dx = p.x - star.x,
            dy = p.y - star.y
          const pull = p.near * 1.2 * Math.exp(-(dx * dx + dy * dy) / 0.15) * dt
          star.x += dx * pull
          star.y += dy * pull
          // Turned back at the circle's edge.
          if (
            star.x * star.x + star.y * star.y > 0.72 &&
            star.x * star.vx + star.y * star.vy > 0
          ) {
            star.vx = -star.vx
            star.vy = -star.vy
          }
        }
        // The lines in four strengths, each drawn as one path.
        const links: string[] = ["", "", "", ""]
        const join = (
          ax: number,
          ay: number,
          bx: number,
          by: number,
          strength: number
        ) => {
          links[Math.min(3, Math.floor(strength * 4))] +=
            `M${(ax * k).toFixed(1)} ${(ay * k).toFixed(1)}L${(bx * k).toFixed(1)} ${(by * k).toFixed(1)}`
        }
        field.forEach((a, i) => {
          for (let j = i + 1; j < STARS; j++) {
            const b = field[j],
              d = Math.hypot(a.x - b.x, a.y - b.y)
            if (d < s.reach) join(a.x, a.y, b.x, b.y, 1 - d / s.reach)
          }
          const d = Math.hypot(a.x - p.x, a.y - p.y)
          if (p.near > 0.2 && d < s.reach * 1.4)
            join(a.x, a.y, p.x, p.y, p.near * (1 - d / (s.reach * 1.4)))
        })
        ctx.lineWidth = 0.7
        links.forEach((d, i) => {
          if (!d) return
          ctx.strokeStyle = rgba(tint.a, 0.55 * ((i + 0.5) / 4))
          ctx.stroke(new Path2D(d))
        })
        field.forEach((star, i) => {
          const d = star.size * (1 + s.pulse * 2 * Math.sin(t * 7 + i))
          ctx.drawImage(
            i % 5 ? tint.glowC : tint.glowA,
            star.x * k - d / 2,
            star.y * k - d / 2,
            d,
            d
          )
        })
      }}
    />
  )
}

// ---------- threads ----------

const THREADS = 11
const STEPS = 36
// The height of the threads' waves, how many fit across, and how fast they run.
const WAVES: Record<State, { amp: number; freq: number; speed: number }> = {
  idle: { amp: 0.03, freq: 1.2, speed: 1.2 },
  listening: { amp: 0.06, freq: 1.5, speed: 2.5 },
  busy: { amp: 0.05, freq: 3, speed: 9 },
  attention: { amp: 0.05, freq: 2, speed: 2 },
  speaking: { amp: 0.13, freq: 1.6, speed: 7 },
}

/** Threads of light strung across the circle like a voice's trace: they ripple gently, run fast and fine as the
 * agent works, swell as it speaks, and bend toward the pointer as if drawn by a magnet. */
export function Threads({ state, size }: FormProps) {
  const m = useRef({ ...WAVES[state] })
  const time = useRef(0)
  return (
    <CanvasForm
      state={state}
      size={size}
      draw={({ ctx, dt, p, tint }) => {
        const s = m.current
        ease(s, WAVES[state], dt)
        time.current += dt * s.speed
        ctx.lineCap = "round"
        for (let j = 0; j < THREADS; j++) {
          const y0 = ((j - (THREADS - 1) / 2) / ((THREADS - 1) / 2)) * 0.78
          const w = Math.sqrt(Math.max(0, 0.81 - y0 * y0))
          ctx.beginPath()
          for (let i = 0; i <= STEPS; i++) {
            const x = -w + (2 * w * i) / STEPS
            const envelope = Math.sin((Math.PI * i) / STEPS)
            const pull =
              p.near *
              0.55 *
              Math.exp(-((x - p.x) ** 2 + (y0 - p.y) ** 2) / 0.1)
            const y =
              y0 +
              envelope *
                (s.amp *
                  Math.sin(x * s.freq * Math.PI + time.current + j * 0.6) +
                  (p.y - y0) * pull)
            if (i) ctx.lineTo(x * 90, y * 90)
            else ctx.moveTo(x * 90, y * 90)
          }
          const color = j % 2 ? tint.b : tint.a
          // A wide faint stroke for the glow, then the thread.
          ctx.strokeStyle = rgba(color, 0.16)
          ctx.lineWidth = 5
          ctx.stroke()
          ctx.strokeStyle = rgba(color, 0.9)
          ctx.lineWidth = 1.2
          ctx.stroke()
        }
      }}
    />
  )
}

// ---------- solids ----------

type P3 = [number, number, number]

const PHI = (1 + Math.sqrt(5)) / 2
// Every sign of a point's non-zero coordinates, and its three cyclic orders: how the solids' vertices are written.
const signed = ([x, y, z]: P3): P3[] => {
  const all = new Map<string, P3>()
  for (const a of [1, -1])
    for (const b of [1, -1])
      for (const c of [1, -1])
        all.set(`${a * x},${b * y},${c * z}`, [a * x, b * y, c * z])
  return [...all.values()]
}
const cycled = (ps: P3[]) =>
  ps.flatMap(([x, y, z]): P3[] => [
    [x, y, z],
    [y, z, x],
    [z, x, y],
  ])
const unit = ([x, y, z]: P3): P3 => {
  const l = Math.hypot(x, y, z)
  return [x / l, y / l, z / l]
}

// The five Platonic solids and the truncated icosahedron (a buckyball), each scaled to the unit sphere, in the order
// the form morphs through them.
const SOLIDS = (
  [
    [
      [1, 1, 1],
      [1, -1, -1],
      [-1, 1, -1],
      [-1, -1, 1],
    ],
    signed([1, 1, 1]),
    cycled(signed([1, 0, 0])),
    [...signed([1, 1, 1]), ...cycled(signed([0, 1 / PHI, PHI]))],
    cycled(signed([0, 1, PHI])),
    [
      ...cycled(signed([0, 1, 3 * PHI])),
      ...cycled(signed([1, 2 + PHI, 2 * PHI])),
      ...cycled(signed([PHI, 2, 2 * PHI + 1])),
    ],
  ] as P3[][]
).map((vs) => vs.map(unit))

// Each solid as the same points (as many as the swarm's sphere has) along its edges, ends included, so any one morphs
// point by point into the next; every solid's edge count divides them. Point i of every solid is matched to the i-th
// direction of the swarm's Fibonacci sphere, nearest first and then improved by swapping pairs, so the points travel
// short ways between solids. links are the points joined along an edge; vertex, whether a point is a corner. Built
// as Solids is first drawn, not as the page loads.
type Shape = { at: P3[]; vertex: boolean[]; links: [number, number][] }
let shapes: Shape[] | undefined
const gap = (a: Readonly<P3>, b: Readonly<P3>) =>
  Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
function shapesOf(): Shape[] {
  return (shapes ??= SOLIDS.map((vs) => {
    let least = Infinity
    for (let i = 0; i < vs.length; i++)
      for (let j = i + 1; j < vs.length; j++)
        least = Math.min(least, gap(vs[i], vs[j]))
    const edges: [number, number][] = []
    for (let i = 0; i < vs.length; i++)
      for (let j = i + 1; j < vs.length; j++)
        if (gap(vs[i], vs[j]) < least * 1.01) edges.push([i, j])
    const k = POINTS / edges.length
    if (!Number.isInteger(k))
      throw new Error(
        `orb: ${edges.length} edges do not divide ${POINTS} points`
      )
    const samples: { at: P3; dir: P3; vertex: boolean; j: number }[] = []
    for (const [a, b] of edges)
      for (let j = 0; j < k; j++) {
        const at = vs[a].map((c, n) => c + (vs[b][n] - c) * (j / (k - 1))) as P3
        samples.push({ at, dir: unit(at), vertex: j === 0 || j === k - 1, j })
      }
    // How near sample s's direction is to point i's: their dot product, the larger the nearer.
    const dots = new Float64Array(POINTS * POINTS)
    samples.forEach(({ dir: [a, b, c] }, s) =>
      sphere.forEach(
        ([x, y, z], i) => (dots[s * POINTS + i] = a * x + b * y + c * z)
      )
    )
    const near = (s: number, i: number) => dots[s * POINTS + i]
    const free = samples.map((_, i) => i)
    const order = sphere.map((_, i) => {
      let best = 0
      free.forEach((s, f) => {
        if (near(s, i) > near(free[best], i)) best = f
      })
      return free.splice(best, 1)[0]
    })
    // Swapping two points' samples where that brings both nearer in all, until none does: the greedy pass leaves its
    // last directions whatever samples remain, some across the sphere.
    for (let swapped = true; swapped;) {
      swapped = false
      for (let i = 0; i < POINTS; i++)
        for (let j = i + 1; j < POINTS; j++)
          if (
            near(order[i], j) + near(order[j], i) >
            near(order[i], i) + near(order[j], j) + 1e-9
          ) {
            ;[order[i], order[j]] = [order[j], order[i]]
            swapped = true
          }
    }
    const placeOf = new Map(order.map((s, i) => [s, i]))
    const links: [number, number][] = []
    samples.forEach((s, i) => {
      if (s.j > 0) links.push([placeOf.get(i - 1)!, placeOf.get(i)!])
    })
    return {
      at: order.map((s) => samples[s].at),
      vertex: order.map((s) => samples[s].vertex),
      links,
    }
  }))
}

// Its turn in radians a second, how fast it moves through the solids (1: one every four seconds), and how much it
// pulses.
const SOLID: Record<State, { turn: number; pace: number; pulse: number }> = {
  idle: { turn: 0.25, pace: 1, pulse: 0 },
  listening: { turn: 0.4, pace: 1, pulse: 0.04 },
  busy: { turn: 1.4, pace: 3, pulse: 0 },
  attention: { turn: 0.3, pace: 0.6, pulse: 0.05 },
  speaking: { turn: 0.55, pace: 1.2, pulse: 0.12 },
}
const smooth = (x: number) => x * x * (3 - 2 * x)

/** A wireframe of light that turns and morphs through the five Platonic solids to a buckyball and round again: its
 * points flow from one solid's edges to the next's, swelling as they pass. It leans toward the pointer and its points
 * part round it; it morphs faster as the agent works and pulses as it speaks. */
export function Solids({ state, size }: FormProps) {
  const m = useRef({ ...SOLID[state] })
  const angle = useRef(0)
  const clock = useRef(0)
  const at = useRef(new Float32Array(POINTS * 3))
  // Where motion is reduced, the first solid, whole and still.
  const reduced = useReducedMotion()
  return (
    <CanvasForm
      state={state}
      size={size}
      draw={({ ctx, t, dt, p, tint }) => {
        const s = m.current
        ease(s, SOLID[state], dt)
        if (reduced) angle.current = clock.current = 0
        else {
          angle.current += dt * s.turn
          clock.current += dt * s.pace
        }
        // Each solid held for 2.6 seconds, then 1.4 to morph into the next.
        const step = Math.floor(clock.current / 4),
          e = smooth(clamp((clock.current - step * 4 - 2.6) / 1.4, 0, 1))
        const all = shapesOf()
        const from = all[step % all.length],
          to = all[(step + 1) % all.length]
        const swell =
          (1 + 0.22 * Math.sin(Math.PI * e)) * (1 + s.pulse * Math.sin(t * 7))
        const ay = angle.current + p.x * 0.6,
          ax = 0.4 + angle.current * 0.37 + p.y * 0.6
        const [ca, sa, cx, sx] = [
          Math.cos(ay),
          Math.sin(ay),
          Math.cos(ax),
          Math.sin(ax),
        ]
        // The pointer in the drawing's radii, 70 of the form's 100.
        const qx = p.x / 0.7,
          qy = p.y / 0.7
        const out = at.current
        for (let i = 0; i < POINTS; i++) {
          const a = from.at[i],
            b = to.at[i]
          const px = (a[0] + (b[0] - a[0]) * e) * swell,
            py = (a[1] + (b[1] - a[1]) * e) * swell,
            pz = (a[2] + (b[2] - a[2]) * e) * swell
          const x = px * ca - pz * sa,
            z1 = px * sa + pz * ca,
            y = py * cx - z1 * sx,
            z = py * sx + z1 * cx
          const f = 3.2 / (3.2 - z)
          // Pushed away from the pointer.
          const dx = x * f - qx,
            dy = y * f - qy,
            push = 1 + p.near * 0.5 * Math.exp(-(dx * dx + dy * dy) / 0.08)
          out[i * 3] = (qx + dx * push) * 70
          out[i * 3 + 1] = (qy + dy * push) * 70
          out[i * 3 + 2] = z
        }
        ctx.lineWidth = 0.8
        for (const [shape, w] of [
          [from, 1 - e],
          [to, e],
        ] as const) {
          if (w < 0.02) continue
          ctx.beginPath()
          for (const [i, j] of shape.links) {
            ctx.moveTo(out[i * 3], out[i * 3 + 1])
            ctx.lineTo(out[j * 3], out[j * 3 + 1])
          }
          ctx.strokeStyle = rgba(tint.a, 0.55 * w)
          ctx.stroke()
        }
        for (let i = 0; i < POINTS; i++) {
          const depth = (out[i * 3 + 2] + 1) / 2,
            corner = (from.vertex[i] ? 1 - e : 0) + (to.vertex[i] ? e : 0)
          const d = 2.5 + depth * 5 + corner * (4 + depth * 6)
          ctx.globalAlpha = 0.2 + depth * 0.8
          ctx.drawImage(
            corner > 0.5 ? tint.glowB : tint.glowA,
            out[i * 3] - d / 2,
            out[i * 3 + 1] - d / 2,
            d,
            d
          )
        }
      }}
    />
  )
}

// ---------- rings ----------

// Each ring's plane, by its tilt toward the viewer and its turn about the centre, its size, and the seconds a comet
// takes to go round it.
const RINGS = [
  { tilt: 72, turn: 0, inset: 4, s: 7 },
  { tilt: 72, turn: 60, inset: 10, s: 9 },
  { tilt: 72, turn: 120, inset: 16, s: 11 },
  { tilt: 30, turn: 90, inset: 24, s: 14 },
]
const RINGS_SPEED: Record<State, number> = {
  idle: 1,
  listening: 1.8,
  busy: 4.5,
  attention: 1.4,
  speaking: 2.6,
}

/** Rings on tilted planes round a glowing core, a comet running round each; the whole tips toward the pointer, the
 * rings turn faster as the agent works, and the core beats as it speaks. CSS draws and runs it (orb.css). */
export function Rings({ state, size }: FormProps) {
  const reduced = useReducedMotion()
  const root = useRef<HTMLDivElement>(null)
  useLean(root, reduced)
  useTurnRate(root, RINGS_SPEED[state], reduced)
  return (
    <div
      ref={root}
      className={`eye form-rings ${state}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <div className="r-tilt">
        <div className="r-core" />
        {RINGS.map((r, i) => (
          <div
            key={i}
            className="r-plane"
            style={
              {
                inset: `${r.inset}%`,
                "--tilt": `${r.tilt}deg`,
                "--turn": `${r.turn}deg`,
              } as CSSProperties
            }
          >
            <div className="r-ring" style={{ "--i": i } as CSSProperties}>
              <div
                className="r-spin"
                style={{ animationDuration: `${r.s}s` }}
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
