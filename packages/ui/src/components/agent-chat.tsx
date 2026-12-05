// The agent chat: thread list on the left, the thread on the right, filling its container (a page,
// a panel: the host gives it a height).
//   <div className="h-dvh"><AgentChat url="https://my-app.example/agent" /></div>
// Children mount inside the runtime: the app's own tools (assistant-ui's useAssistantTool).
// `artifacts` turns artifacts on, with their panel beside the thread. `components` fills or replaces the
// thread's slots, as AgentThread's (a voice chat in the composer: ComposerVoice).
import { useMemo } from "react"
import { AgentProvider, type AgentProviderProps } from "@harness-ui/ui/components/agent-provider"
import { AgentThread } from "@harness-ui/ui/components/agent-thread"
import type { ThreadComponents } from "@harness-ui/ui/components/assistant-ui/elements/thread.aui"
import { artifactInstructions, ArtifactPanel, Artifacts, artifacts as artifactTools } from "@harness-ui/ui/components/artifacts"
import { ThreadList } from "@harness-ui/ui/components/assistant-ui/elements/thread-list.aui"
import { McpAppPane } from "@harness-ui/ui/components/mcp-apps"

export function AgentChat({
  children,
  artifacts,
  components,
  onNewThread,
  toolkit,
  instructions,
  ...options
}: AgentProviderProps & { artifacts?: boolean; components?: ThreadComponents; onNewThread?: (() => void) | undefined }) {
  const tools = useMemo(() => (artifacts ? { ...toolkit, ...artifactTools } : toolkit), [artifacts, toolkit])
  const told = useMemo(
    () => (artifacts ? Promise.resolve(instructions).then((i) => [i, artifactInstructions].filter(Boolean).join("\n\n")) : instructions),
    [artifacts, instructions]
  )
  const chat = (
    <AgentProvider {...options} toolkit={tools} instructions={told} interactables={artifacts}>
      {children}
      <div className="flex h-full" data-harness-ui-private>
        <aside className="hidden w-64 shrink-0 overflow-y-auto border-r p-2 md:block">
          <ThreadList onNewThread={onNewThread} />
        </aside>
        <div className="relative flex min-w-0 flex-1">
          <div className="min-w-0 flex-1">
            <AgentThread components={components} />
          </div>
          {artifacts ? <ArtifactPanel /> : null}
          <McpAppPane />
        </div>
      </div>
    </AgentProvider>
  )
  return artifacts ? <Artifacts>{chat}</Artifacts> : chat
}
