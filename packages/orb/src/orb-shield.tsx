// While the orb or an MCP app's window is dragged, a pane over the whole page takes the pointer, as the desktop's
// windows do (desktop-react window.tsx, its data-shield): a pointer released over a frame goes to the frame's own
// document, and the drag would never end. It is the gesture's own, so it goes when the gesture or its component does.
import { createPortal } from "react-dom"

export function Shield({ cursor = "grabbing" }: { cursor?: string }) {
  return createPortal(<div className="orb-shield" style={{ cursor }} aria-hidden="true" />, document.body)
}
