// An MCP app's window on the page: where the orb's chat opens an app that needs room, as AgentChat opens one in its
// pane (McpAppPane, whose state it takes, useMcpAppPane). The app stays the answer's: its view is drawn from the answer
// and pinned over this window's body (setPane), so it is never reloaded on the way, and the answer says it is shown in
// another pane, with "Show here". The window's one control puts it back in the answer, as Escape does; it is moved by
// its title bar (motion's drag, inside the page) and sized from its corner.
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react"
import { motion, useDragControls, useMotionValue } from "motion/react"
import { Minimize2 } from "lucide-react"
import { useMcpAppPane } from "@harness-ui/ui"
import { Shield } from "./orb-shield"

const MIN = { width: 320, height: 240 }
const STEP = 24 // a key's resize

// Its first size, within the screen (on a screen narrower than its least size, the screen's), and its place, centred
// across it near the top.
const first = () => {
  const width = Math.min(innerWidth - 16, Math.max(MIN.width, Math.min(640, innerWidth - 32)))
  const height = Math.min(innerHeight - 16, Math.max(MIN.height, Math.min(460, innerHeight - 96)))
  return { width, height, left: Math.max(8, (innerWidth - width) / 2), top: Math.max(8, Math.min(innerHeight * 0.08, innerHeight - height - 8)) }
}
// A size asked for, kept inside the screen from where the window is now (its box, wherever it was dragged).
const fit = (width: number, height: number, at: Element | null) => {
  const { left = 8, top = 8 } = at?.getBoundingClientRect() ?? {}
  const room = { width: innerWidth - Math.max(0, left) - 8, height: innerHeight - Math.max(0, top) - 8 }
  return {
    width: Math.max(Math.min(MIN.width, room.width), Math.min(room.width, width)),
    height: Math.max(Math.min(MIN.height, room.height), Math.min(room.height, height)),
  }
}

export function OrbAppWindow() {
  const app = useMcpAppPane("pip") // a floating window over the page: MCP Apps' picture-in-picture
  // Drawn afresh each time an app opens in it, so it opens to fit the screen as it is then.
  return app ? <Window app={app} /> : null
}

function Window({ app }: { app: NonNullable<ReturnType<typeof useMcpAppPane>> }) {
  const drag = useDragControls()
  const room = useRef<HTMLDivElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const [place, setPlace] = useState(first)
  const x = useMotionValue(0) // where it was dragged to, from its place
  const y = useMotionValue(0)
  const [size, setSize] = useState(() => ({ width: place.width, height: place.height }))
  const [moving, setMoving] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  // The screen made smaller, the window is made to fit it again.
  useEffect(() => {
    const refit = () => {
      const r = box.current?.getBoundingClientRect()
      // Left where the screen no longer has room for it (a large screen made small), it opens there afresh.
      if (r && (r.left + Math.min(MIN.width, innerWidth - 16) > innerWidth || r.top + Math.min(MIN.height, innerHeight - 16) > innerHeight)) {
        const again = first()
        x.set(0)
        y.set(0)
        setPlace(again)
        return setSize({ width: again.width, height: again.height })
      }
      setSize((s) => fit(s.width, s.height, box.current))
    }
    addEventListener("resize", refit)
    return () => removeEventListener("resize", refit)
  }, [x, y])
  // Opened, its button has the focus, so Escape reaches it (McpAppPane's, after goose's useDisplayMode.ts:191-199); put
  // back, the focus goes back where it was, if that is still there (else the answer's Expand takes it, mcp-apps.tsx).
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    back.current?.focus()
    return () => {
      if (before?.isConnected && before !== document.body) before.focus()
    }
  }, [])
  const { open, setOpen, setPane } = app
  const putBack = () => setOpen(null)

  const resize = (e: ReactPointerEvent<HTMLButtonElement>) => {
    e.preventDefault()
    const grip = e.currentTarget
    grip.setPointerCapture(e.pointerId)
    const from = { x: e.clientX, y: e.clientY, ...size }
    const move = (m: PointerEvent) => setSize(fit(from.width + m.clientX - from.x, from.height + m.clientY - from.y, box.current))
    const done = () => {
      grip.removeEventListener("pointermove", move)
      grip.removeEventListener("lostpointercapture", done)
    }
    grip.addEventListener("pointermove", move)
    grip.addEventListener("lostpointercapture", done)
  }
  // The arrow keys size it too, as the chat's modal's resize handle does.
  const resizeByKey = (e: ReactKeyboardEvent) => {
    const by = { ArrowRight: [STEP, 0], ArrowLeft: [-STEP, 0], ArrowDown: [0, STEP], ArrowUp: [0, -STEP] }[e.key]
    if (!by) return
    e.preventDefault()
    setSize(fit(size.width + by[0], size.height + by[1], box.current))
  }

  return (
    <div ref={room} className="orb-window-room">
      <motion.div
        ref={box}
        role="dialog"
        aria-label={open.title}
        className="orb-window"
        style={{ ...size, left: place.left, top: place.top, x, y }}
        drag
        dragControls={drag}
        dragListener={false}
        dragMomentum={false}
        dragElastic={0}
        dragConstraints={room}
        onDragStart={() => setMoving(true)}
        onDragEnd={() => setMoving(false)}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.defaultPrevented) putBack()
        }}
      >
        <header
          className="orb-window-bar"
          onPointerDown={(e) => {
            if (!(e.target as Element).closest("button")) drag.start(e)
          }}
        >
          <span className="orb-window-title">{open.title}</span>
          <button
            ref={back}
            type="button"
            className="orb-window-back"
            onClick={putBack}
            aria-label="Put back in the answer"
            title="Put back in the answer"
          >
            <Minimize2 size={14} aria-hidden="true" />
          </button>
        </header>
        {/* The app's view is under this, pinned over it (mcp-apps.tsx). */}
        <div ref={setPane} className="orb-window-body" />
        <div className="orb-window-edge">
          <button
            type="button"
            className="orb-window-grip"
            onPointerDown={resize}
            onKeyDown={resizeByKey}
            aria-label="Resize the window (arrow keys)"
            title="Drag, or use the arrow keys, to resize"
          />
        </div>
      </motion.div>
      {moving ? <Shield /> : null}
    </div>
  )
}
