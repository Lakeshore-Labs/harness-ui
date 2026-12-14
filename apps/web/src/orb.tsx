// ?layout=orb: the chat as harness-ui's orb (@harness-ui/orb), docked in the corner of the host's page, with the
// page's voice call. ?layout=orbs: two chats, each its own AgentProvider (another session; with ?url2=, another
// harness), each an orb, stacked in their corner (OrbLayer). Loaded only for these layouts, as its own chunk.
import type { ComponentProps } from "react"
import { Orb, OrbLayer } from "@harness-ui/orb"
import { AgentProvider } from "@harness-ui/ui"
import "@harness-ui/orb/orb.css"
import { orbVoice } from "./voice"

export function OrbsChat({ provider, url2 }: { provider: Omit<ComponentProps<typeof AgentProvider>, "children">; url2?: string }) {
  return (
    <div className="pointer-events-none fixed inset-0">
      <OrbLayer>
        <AgentProvider {...provider}>
          <Orb name="Assistant" docked voice={orbVoice} spotKey="harness-ui.orbs.first" />
        </AgentProvider>
        <AgentProvider {...provider} url={url2 ?? provider.url}>
          <Orb name="Second" docked voice={orbVoice} spotKey="harness-ui.orbs.second" />
        </AgentProvider>
      </OrbLayer>
    </div>
  )
}

export default function OrbChat() {
  return (
    <div className="pointer-events-none fixed inset-0">
      <Orb name="Assistant" docked voice={orbVoice} />
    </div>
  )
}
