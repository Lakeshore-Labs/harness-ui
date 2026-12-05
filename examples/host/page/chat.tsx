// The desktop's Chat app: the thread, and the artifacts the person opened from its cards as tabs under it. The tabs are
// this page's policy (harness-ui draws them): a card opens its artifact as the last tab, or shows it if it's open;
// closing a tab shows its neighbour. The thread fills its parent; its routes are the host's, at /agent.
import { unstable_useInteractableState } from "@assistant-ui/react"
import { useState } from "react"
import { AgentProvider, AgentThread, ArtifactPanel, Artifacts, PanelTabs, artifactInstructions, artifacts } from "@harness-ui/ui"

// A tab's label is its artifact's title, as assistant-ui has it (an interactable's state, read by id).
function Title({ id }: { id: string }) {
  const [state] = unstable_useInteractableState<{ title?: string }>(id)
  return <>{state?.title || "Untitled artifact"}</>
}

export function Chat() {
  const [open, setOpen] = useState<string[]>([])
  const [shown, setShown] = useState("")
  const close = (id: string) => {
    const at = open.indexOf(id)
    const rest = open.filter((tab) => tab !== id)
    setOpen(rest)
    if (shown === id) setShown(rest[Math.min(at, rest.length - 1)] ?? "")
  }
  return (
    <Artifacts
      onOpen={({ id }) => {
        setOpen((tabs) => (tabs.includes(id) ? tabs : [...tabs, id]))
        setShown(id)
      }}
    >
      <AgentProvider url="/agent" toolkit={artifacts} instructions={artifactInstructions} interactables>
        <div className="flex h-full flex-col">
          <div className="min-h-0 flex-1">
            <AgentThread />
          </div>
          <PanelTabs
            items={open.map((id) => ({ id, label: <Title id={id} />, content: <ArtifactPanel id={id} /> }))}
            value={shown}
            onValueChange={setShown}
            onClose={close}
          />
        </div>
      </AgentProvider>
    </Artifacts>
  )
}
