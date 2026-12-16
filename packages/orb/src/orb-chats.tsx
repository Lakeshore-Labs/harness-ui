// The person's chats, in the conversation's place, as the chat's modal lists them (AssistantModalThreadList): its search
// and its thread list's items. Choosing one goes back to it.
import { useState } from "react"
import { ThreadListItems, ThreadListRoot, ThreadListSearch } from "@harness-ui/ui/components/assistant-ui/elements/thread-list.aui"

export function OrbChats({ onPick }: { onPick(): void }) {
  const [search, setSearch] = useState("")
  return (
    <ThreadListRoot
      className="orb-chats"
      onClick={(e) => {
        if ((e.target as Element).closest("[data-slot='aui_thread-list-item-trigger']")) onPick()
      }}
    >
      <ThreadListSearch value={search} onValueChange={setSearch} />
      <ThreadListItems searchQuery={search} />
    </ThreadListRoot>
  )
}
