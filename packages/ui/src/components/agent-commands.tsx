// The agent's slash commands (ACP available commands) in Thread's `components.ComposerTriggers`
// slot: typing "/" lists them (assistant-ui's trigger popover), and picking one leaves "/name" in
// the message, which is how ACP runs a command: as the prompt's text.
import { useMemo } from "react"
import { unstable_useSlashCommandAdapter, type Unstable_DirectiveFormatter } from "@assistant-ui/react"
import { useAgentState } from "@harness-ui/react"
import { ComposerTriggerPopover } from "@harness-ui/ui/components/assistant-ui/elements/composer-trigger-popover.aui"

// A command is the prompt's text starting with "/name" (ACP: "The Agent recognizes the command
// prefix"), so the list opens only for a "/" that starts the message, as one word up to the caret:
// assistant-ui's own rule (detectTrigger) at the start only. A "/" later on, as in a path
// ("rm /tmp/x"), is text: with the list open there, Enter selected nothing and sent nothing.
const atStart = (text: string, char: string, caret: number) => {
  if (!text.startsWith(char) || caret < char.length || /\s/u.test(text.slice(0, caret))) return null
  return { query: text.slice(char.length, caret), offset: 0, endOffset: caret }
}

// Plain "/name" text, not assistant-ui's directive markup: the agent reads the prompt as written.
const acpCommand: Unstable_DirectiveFormatter = {
  serialize: (item) => `/${item.id}`,
  parse: (text) => [{ kind: "text", text }],
}

export function AgentCommands() {
  const commands = useAgentState()?.commands ?? []
  const slash = unstable_useSlashCommandAdapter({
    commands: commands.map((c) => ({ id: c.name, description: c.description, execute: () => {} })),
  })
  // The same matches, a command whose name starts with what was typed first, then one whose name
  // has it, then one whose description does (the adapter keeps the agent's order).
  const adapter = useMemo(
    () => ({
      ...slash.adapter,
      search: (query: string) => {
        const q = query.toLowerCase()
        const rank = (name: string) => (name.toLowerCase().startsWith(q) ? 0 : name.toLowerCase().includes(q) ? 1 : 2)
        return (slash.adapter.search?.(query) ?? []).toSorted((a, b) => rank(a.id) - rank(b.id))
      },
    }),
    [slash.adapter],
  )
  // Some descriptions run long: two lines each.
  return (
    <ComposerTriggerPopover
      action={{ ...slash.action, formatter: acpCommand }}
      adapter={adapter}
      char="/"
      matcher={atStart}
      className="max-h-80 overflow-y-auto [&_[role=option]_.text-xs]:line-clamp-2"
    />
  )
}
