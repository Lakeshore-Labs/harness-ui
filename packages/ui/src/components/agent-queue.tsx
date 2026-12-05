// Messages sent while the agent works: assistant-ui's message queue (the registry element's
// runtime mode: ComposerPrimitive.Queue and QueueItemPrimitive). They go when the turn ends (the
// next ACP prompt), or now, into the running turn, by the arrow: ACP steering. Ours, as
// QueueItemPrimitive.Steer cancels the run and resends instead.
import { ComposerPrimitive, QueueItemPrimitive, useAui, useAuiState } from "@assistant-ui/react"
import { ArrowUpIcon, XIcon } from "lucide-react"
import { useAgent } from "@harness-ui/ui/components/agent-provider"
import { field, ghostButton, mono } from "@harness-ui/ui/components/assistant-ui/elements/surfaces"
import { cn } from "@harness-ui/ui/lib/utils"

/** Thread's `components.ComposerQueue` slot. */
export function AgentQueue() {
  const queueLength = useAuiState((s) => s.composer.queue.length)
  if (queueLength === 0) return null
  return (
    <div className="mb-2 flex w-full flex-col gap-2">
      <div className="flex items-baseline justify-between px-1">
        <span className={cn(mono, "text-muted-foreground")}>{queueLength} queued</span>
        <span className={cn(mono, "text-muted-foreground")}>sends when this finishes</span>
      </div>
      <ul className="flex flex-col gap-1.5">
        <ComposerPrimitive.Queue>
          {({ queueItem }) => (
            <li key={queueItem.id} className={cn(field, "flex items-center gap-2.5 rounded-2xl py-2 pr-2 pl-3")}>
              <span className="text-foreground/60 min-w-0 flex-1 truncate text-[13.5px]">
                <QueueItemPrimitive.Text />
              </span>
              <SteerNow />
              <QueueItemPrimitive.Remove aria-label="Remove from queue" className={cn(ghostButton, "size-6 shrink-0")}>
                <XIcon className="size-3.5" />
              </QueueItemPrimitive.Remove>
            </li>
          )}
        </ComposerPrimitive.Queue>
      </ul>
    </div>
  )
}

// Sends the queue item into the running turn. It leaves the queue first, so the queue can't also
// send it when the turn ends meanwhile; not taken (no turn running, or the request failed), it
// goes back as the next message (thread.append, through the queue). Steering sends text: an item
// with files waits its turn.
function SteerNow() {
  const { steer } = useAgent()
  const aui = useAui()
  const parts = useAuiState((s) => s.queueItem.parts)
  if (parts.some((p) => p.type !== "text")) return null
  const text = parts.map((p) => (p.type === "text" ? p.text : "")).join("")
  return (
    <button
      aria-label="Send now"
      className={cn(ghostButton, "size-6 shrink-0")}
      onClick={() => {
        aui.queueItem.remove()
        void steer(text).then((steered) => {
          if (!steered) aui.thread.append({ role: "user", content: [{ type: "text", text }] })
        })
      }}
      title="Send now"
      type="button"
    >
      <ArrowUpIcon className="size-3.5" />
    </button>
  )
}
