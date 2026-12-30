// A host holding the SDK's AppBridge for each of three frames, passing each with its iframe to
// useAppBridgeTools. The check reads window.toolkit (the views' tools) and window.pageTools (the
// page's), and drives the frames through window.removeFrame and window.closeFrame.
// With ?sandboxed, one frame only: sandboxed.html, served as a page of no origin (CSP sandbox), and
// window.frameCall calls a frame's own tool, as its bridge does.
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge"
import { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { useAppBridgeTools } from "@harness-ui/ui/components/app-bridge-tools"
import { pageTools } from "@harness-ui/ui/page/tools"

declare global {
  interface Window {
    toolkit: unknown
    pageTools: unknown
    removeFrame: (n: number) => void
    closeFrame: (n: number) => Promise<void>
    frameCall: (n: number, name: string, args: Record<string, unknown>) => Promise<unknown>
  }
}

const frames = new Map<number, { iframe: HTMLIFrameElement; bridge: AppBridge }>()
const sandboxed = new URLSearchParams(location.search).has("sandboxed")
for (const n of sandboxed ? [1] : [1, 2, 3]) {
  const iframe = document.createElement("iframe")
  if (n === 3) iframe.sandbox.add("allow-scripts") // the hostile one, of no origin: the page can't read it
  document.body.append(iframe)
  const bridge = new AppBridge(null, { name: "host", version: "0" }, {})
  await bridge.connect(new PostMessageTransport(iframe.contentWindow!, iframe.contentWindow!))
  iframe.src = `./${sandboxed ? "sandboxed" : "frame"}.html?n=${n}`
  frames.set(n, { iframe, bridge })
}

function Host() {
  const [bridges, setBridges] = useState(() => [...frames.values()])
  // AgentProvider combines two independent sets of bridges, the chat's and the page's.
  const page = useAppBridgeTools(bridges.filter((f) => f !== frames.get(3)))
  const chat = useAppBridgeTools(bridges.filter((f) => f === frames.get(3)))
  useEffect(() => void ((window.toolkit = { ...chat, ...page }), (window.pageTools = pageTools)), [chat, page])
  useEffect(() => {
    window.removeFrame = (n) => {
      const { iframe, bridge } = frames.get(n)!
      iframe.remove()
      setBridges((all) => all.filter((f) => f.bridge !== bridge))
    }
    window.closeFrame = (n) => frames.get(n)!.bridge.close()
    window.frameCall = (n, name, args) => frames.get(n)!.bridge.callTool({ name, arguments: args })
  }, [])
  return null
}
createRoot(document.getElementById("root")!).render(<Host />)
