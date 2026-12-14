// An MCP app's window on the page: where the orb's chat opens an app that needs room, as AgentChat opens one in its
// pane (McpAppPane, whose state it takes, useMcpAppPane). The app stays the answer's: its view is drawn from the answer
// and pinned over this window's body (setPane), so it is never reloaded on the way, and the answer says it is shown in
// another pane, with "Show here". The window's one control puts it back in the answer, as Escape does; it is moved by
// its title bar (motion's drag, inside the page) and sized from its corner.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react"
import { motion, useDragControls } from "motion/react"
import { Minimize2 } from "lucide-react"
import { useMcpAppPane } from "@harness-ui/ui"

const MIN = { width: 360, height: 260 }

export function OrbAppWindow() {
  const app = useMcpAppPane()
  const drag = useDragControls()
  const room = useRef<HTMLDivElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const [size, setSize] = useState({ width: 640, height: 460 })
  // Opened, its button has the focus, so Escape reaches it (McpAppPane's, after goose's useDisplayMode.ts:191-199).
  const shown = Boolean(app)
  useEffect(() => void (shown && back.current?.focus()), [shown])
  if (!app) return null
  const { open, setOpen, setPane } = app
  const putBack = () => setOpen(null)

  const resize = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    const grip = e.currentTarget
    grip.setPointerCapture(e.pointerId)
    const from = { x: e.clientX, y: e.clientY, ...size }
    const move = (m: PointerEvent) =>
      setSize({
        width: Math.max(MIN.width, Math.min(innerWidth - 16, from.width + m.clientX - from.x)),
        height: Math.max(MIN.height, Math.min(innerHeight - 16, from.height + m.clientY - from.y)),
      })
    const done = () => {
      grip.removeEventListener("pointermove", move)
      grip.removeEventListener("lostpointercapture", done)
    }
    grip.addEventListener("pointermove", move)
    grip.addEventListener("lostpointercapture", done)
  }

  return (
    <div ref={room} className="orb-window-room">
      <motion.div
        role="dialog"
        aria-label={open.title}
        className="orb-window"
        style={size}
        drag
        dragControls={drag}
        dragListener={false}
        dragMomentum={false}
        dragElastic={0}
        dragConstraints={room}
        // While it is dragged, frames take no pointer events: a release over the app's frame would go to the frame's
        // document, and the drag would never end.
        onDragStart={() => (document.documentElement.dataset.orbDragging = "")}
        onDragEnd={() => delete document.documentElement.dataset.orbDragging}
        initial={{ opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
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
        {/* The app's view is pinned over this (mcp-apps.tsx). */}
        <div ref={setPane} className="orb-window-body" />
        <div className="orb-window-edge">
          <div className="orb-window-grip" onPointerDown={resize} aria-hidden="true" />
        </div>
      </motion.div>
    </div>
  )
}
