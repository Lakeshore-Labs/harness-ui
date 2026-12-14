// The call's client tools. Port of Happy's packages/happy-app/sources/realtime/realtimeClientTools.ts@b5acacf
// (MIT, see NOTICE): sendMessageToSession (:20-44) as v3's `message` with one thread, so `text` alone
// (docs/agent-voice-call.md@7b5683b70:1012-1044). No permission tool: approvals stay in the app (:888-889).
import type { ThreadRuntime } from "@assistant-ui/react"
import type { CallThread } from "./types"

// Words sent while a turn is open (running, or waiting on an approval, when a new prompt is refused) go into that
// turn, as the composer's queue sends one mid-turn (ui agent-queue.tsx: steer, else append); otherwise a new turn.
// live: whether the words may still go to this thread (the call is on, and its thread is still the one open): asked
// before they go, and again when a steer comes back refused, as the thread may have changed while it was on its way.
export function sendToThread(thread: ThreadRuntime, steer: (text: string) => Promise<boolean>, text: string, live: () => boolean = () => true) {
  const { isRunning, messages } = thread.getState()
  const last = messages.at(-1)
  const open = isRunning || (last?.role === "assistant" && last.status?.type === "requires-action")
  const append = () => void thread.append({ role: "user", content: [{ type: "text", text }] })
  if (!live()) return
  if (!open) return append()
  void steer(text).then((steered) => {
    if (!steered && live()) append()
  })
}

// The voice agent's tools for one call (session.ts): its send (Happy's sync.sendMessage to the call's session, :34)
// and its Stop, to the call's thread; once the call is over, nothing.
export function toolsFor(thread: CallThread, live: () => boolean) {
  return {
    /**
     * Send the person's words to the thread: into the running turn if there is one.
     */
    message: async (parameters: unknown) => {
      const text = (parameters as { text?: unknown } | null)?.text
      if (typeof text !== "string" || text === "") {
        console.error("voice: the message tool's parameters aren't valid:", parameters)
        return "error (invalid parameters)"
      }
      if (!live()) return "error (the call is over)"
      thread.send(text)
      return "ok"
    },

    /**
     * Stop the running turn, as the composer's Stop does (ACP session/cancel).
     */
    stop: async () => {
      if (!live()) return "error (the call is over)"
      thread.stop()
      return "ok"
    },
  }
}
