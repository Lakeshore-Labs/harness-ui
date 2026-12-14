// What the orb offers before a conversation: the person's latest conversations to go back to, and the apps the host
// names to ask for, as chips round the orb.
import { useMemo, type CSSProperties } from "react"
import { ThreadPrimitive, useAuiState } from "@assistant-ui/react"
import { useAgent } from "@harness-ui/ui"
import { AppWindow, History } from "lucide-react"

// Where each chip sits round the orb, by its angle from the orb's right, clockwise: left and right in turn, the upper
// first. As many chips as places, the conversations first.
const PLACES = [200, -20, 160, 20]
const CONVERSATIONS = 2

// A chip's place and the order it rises in; one on the left grows leftward, away from the orb.
const place = (i: number) => ({
  "data-side": Math.cos((PLACES[i] * Math.PI) / 180) < 0 ? "left" : "right",
  style: { "--i": i, "--angle": `${PLACES[i]}deg` } as CSSProperties,
})

export function Starters({ apps }: { apps: string[] }) {
  const { runtime } = useAgent()
  const items = useAuiState((s) => s.threads.threadItems)
  const shown = useAuiState((s) => s.threads.mainThreadId)
  // The latest conversations with a title, each title once, but the one shown; then the host's apps, in its order.
  const recent = useMemo(
    () =>
      items
        .filter((t) => t.status === "regular" && t.title && t.id !== shown)
        .toSorted(
          (a, b) =>
            (b.lastMessageAt?.getTime() ?? 0) -
            (a.lastMessageAt?.getTime() ?? 0)
        )
        .filter((t, i, all) => all.findIndex((u) => u.title === t.title) === i) // the latest of a title only
        .slice(0, CONVERSATIONS),
    [items, shown]
  )
  const open = apps.slice(0, PLACES.length - recent.length)
  if (!recent.length && !open.length) return null
  let i = 0
  return (
    <div className="orb-starters">
      {recent.map(({ id, title }) => (
        <button
          key={id}
          type="button"
          className="orb-chip"
          {...place(i++)}
          onClick={() => void runtime.threads.switchToThread(id)}
          title="Go back to this conversation"
        >
          <History size={14} aria-hidden="true" />
          <span>{title}</span>
        </button>
      ))}
      {open.map((app) => (
        <ThreadPrimitive.Suggestion
          key={app}
          prompt={`Open ${app}`}
          send
          className="orb-chip"
          {...place(i++)}
        >
          <AppWindow size={14} aria-hidden="true" />
          <span>Open {app}</span>
        </ThreadPrimitive.Suggestion>
      ))}
    </div>
  )
}
