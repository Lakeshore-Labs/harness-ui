import { useEffect, useRef, useState, type ReactNode } from "react"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge"
import { connectFrame, getToolUiResourceUri, readApp, RESOURCE_MIME_TYPE, type Tool } from "./index"

type Props = {
  /** Streamable HTTP endpoint, already scoped to the tool's account. */
  endpoint: string
  sandbox: string
  tool: Tool
  input: Record<string, unknown>
  result: Parameters<AppBridge["sendToolResult"]>[0]
  fallback?: ReactNode
  className?: string
}

/** Render the result of a completed call. Mounting or reconnecting a view
 * must never cause the original tool to run again. */
export function McpApp({ endpoint, sandbox, tool, input, result, fallback, className }: Props) {
  const ref = useRef<HTMLIFrameElement>(null)
  const uri = getToolUiResourceUri(tool)
  const [failed, setFailed] = useState<Props["result"]>()
  useEffect(() => {
    const frame = ref.current
    if (!uri || !frame || failed === result) return
    const info = { name: "MCP Apps", version: "1" }
    const client = new Client(info, {
      capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [RESOURCE_MIME_TYPE] } } },
    })
    let bridge: AppBridge | undefined, detach: (() => void) | undefined
    let ready = false,
      live = true
    const fail = () => {
      if (live) setFailed(result)
    }
    const timer = window.setTimeout(fail, 30_000)
    async function load(frame: HTMLIFrameElement, uri: string) {
      const url = new URL(endpoint, location.href)
      await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { redirect: "error" } }))
      if (!live) return
      const resource = await readApp(client, uri)
      if (!live) return
      if (!resource) throw new Error("Missing MCP App HTML")
      const b = new AppBridge(
        client,
        info,
        { serverTools: {}, serverResources: {} },
        {
          hostContext: {
            platform: "web",
            displayMode: "inline",
            availableDisplayModes: ["inline"],
            toolInfo: { tool },
          },
        }
      )
      bridge = b
      b.addEventListener("initialized", async () => {
        if (!live) return
        window.clearTimeout(timer)
        ready = true
        try {
          await b.sendToolInput({ arguments: input })
          if (live) await b.sendToolResult(result)
        } catch {
          fail()
        }
      })
      b.addEventListener("sizechange", ({ height }) => {
        if (height && height > 0) frame.style.height = Math.min(1600, Math.ceil(height)) + "px"
      })
      detach = connectFrame(frame, b, { sandbox, client, resource, onError: fail })
    }
    void load(frame, uri).catch(fail)
    return () => {
      live = false
      window.clearTimeout(timer)
      detach?.()
      const close = async () => {
        if (bridge) {
          if (ready) await bridge.teardownResource({}, { timeout: 1000 }).catch(() => {})
          await bridge.close().catch(() => {})
        }
        await client.close()
      }
      void close().catch(() => {})
    }
  }, [uri, endpoint, sandbox, tool, input, result, failed])
  if (!uri) return fallback ?? null
  if (failed === result)
    return (
      <>
        <p role="alert">Unable to open the MCP App.</p>
        {fallback}
      </>
    )
  return <iframe ref={ref} title={tool.title || tool.name} className={className} />
}
