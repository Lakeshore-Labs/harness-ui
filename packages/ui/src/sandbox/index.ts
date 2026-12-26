import type { Transport } from "@modelcontextprotocol/client"
import { JSONRPCMessageSchema } from "@modelcontextprotocol/core"

/** Connect an MCP AppBridge to a mounted iframe at the sandbox proxy's origin.
 * The frame's window survives navigation, so check the origin in both directions. */
export function sandboxTransport(frame: HTMLIFrameElement, origin: string): Transport {
  const target = frame.contentWindow
  if (!target || new URL(origin).origin !== origin) throw new TypeError("Expected a mounted frame and its sandbox origin")

  function receive(event: MessageEvent) {
    if (event.source !== target || event.origin !== origin) return
    const result = JSONRPCMessageSchema.safeParse(event.data)
    if (result.success) channel.onmessage?.(result.data)
    else if (event.data?.jsonrpc === "2.0") channel.onerror?.(result.error)
  }

  const channel: Transport = {
    async start() {
      window.addEventListener("message", receive)
    },
    async send(message) {
      target.postMessage(message, origin)
    },
    async close() {
      window.removeEventListener("message", receive)
      channel.onclose?.()
    },
  }
  return channel
}
