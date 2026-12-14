import type { ThreadRuntime } from "@assistant-ui/react"

/** Sends text as the composer does mid-turn: into the turn that is open (running, or waiting on an approval, when a new
 *  prompt is refused), by the agent's steer (ACP steering); a turn not open, or a steer not taken, sends it as the next
 *  message. live: whether it may still go, asked before it goes and again when a steer comes back refused (the voice's
 *  call, its thread still open). */
export function steerOrAppend(thread: ThreadRuntime, steer: (text: string) => Promise<boolean>, text: string, live: () => boolean = () => true) {
  if (!live()) return
  const { isRunning, messages } = thread.getState()
  const last = messages.at(-1)
  const open = isRunning || (last?.role === "assistant" && last.status?.type === "requires-action")
  const append = () => void thread.append({ role: "user", content: [{ type: "text", text }] })
  if (!open) return append()
  void steer(text).then((steered) => {
    if (!steered && live()) append()
  })
}
