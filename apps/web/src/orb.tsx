// ?layout=orb: the chat as harness-ui's orb (@harness-ui/orb), docked in the corner of the host's page, with the
// page's voice call. Loaded only for this layout, as its own chunk.
import { Orb } from "@harness-ui/orb"
import "@harness-ui/orb/orb.css"
import { orbVoice } from "./voice"

export default function OrbChat() {
  return (
    <div className="pointer-events-none fixed inset-0">
      <Orb name="Assistant" docked voice={orbVoice} />
    </div>
  )
}
