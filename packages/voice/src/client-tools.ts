// The call's client tools. Port of Happy's packages/happy-app/sources/realtime/realtimeClientTools.ts@b5acacf
// (MIT, see NOTICE): sendMessageToSession (:20-44) as v3's `message` with one thread, so `text` alone
// (docs/agent-voice-call.md@7b5683b70:1012-1044). No permission tool: approvals stay in the app (:888-889).
import type { CallThread } from "./types"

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
