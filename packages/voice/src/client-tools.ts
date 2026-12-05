// The call's client tools. Port of Happy's packages/happy-app/sources/realtime/realtimeClientTools.ts@b5acacf
// (MIT, see NOTICE): sendMessageToSession (:20-44) as v3's `message` with one thread, so `text` alone
// (docs/agent-voice-call.md@7b5683b70:1012-1044). No permission tool: approvals stay in the app (:888-889).
import type { ThreadRuntime } from "@assistant-ui/react"

// Words sent while a turn is open (running, or waiting on an approval, when a new prompt is refused) go into that
// turn, as the composer's queue sends one mid-turn (ui agent-queue.tsx: steer, else append); otherwise a new turn.
export function sendToThread(thread: ThreadRuntime, steer: (text: string) => Promise<boolean>, text: string) {
  const { isRunning, messages } = thread.getState()
  const last = messages.at(-1)
  const open = isRunning || (last?.role === "assistant" && last.status?.type === "requires-action")
  const append = () => void thread.append({ role: "user", content: [{ type: "text", text }] })
  if (!open) return append()
  void steer(text).then((steered) => {
    if (!steered) append()
  })
}

// The thread's composer actions, while a VoiceCall is mounted: its send (Happy's sync.sendMessage, :34) and its Stop.
type Thread = { send: (text: string) => void; stop: () => void }
let current: Thread | null = null

export function registerThread(thread: Thread) {
  current = thread
  return () => {
    if (current === thread) current = null
  }
}

export const clientTools = {
  /**
   * Send the person's words to the thread: into the running turn if there is one.
   */
  message: async (parameters: unknown) => {
    const text = (parameters as { text?: unknown } | null)?.text
    if (typeof text !== "string" || text === "" || !current) {
      console.error("voice: the message tool's parameters aren't valid:", parameters)
      return "error (invalid parameters)"
    }
    current.send(text)
    return "ok"
  },

  /**
   * Stop the running turn, as the composer's Stop does (ACP session/cancel).
   */
  stop: async () => {
    if (!current) return "error (no thread)"
    current.stop()
    return "ok"
  },
}
