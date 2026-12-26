// @harness-ui/ui: the chat's public API, one entry (a host can provide it to its apps as one shared
// module). The parts below it (assistant-ui's and shadcn's components) stay importable by path.
export { AgentChat } from "./components/agent-chat"
export { AgentProvider, type AgentProviderProps, useAgent } from "./components/agent-provider"
export { AgentThread, agentComponents } from "./components/agent-thread"
// The agent's slash commands, AgentThread's ComposerTriggers: for a host composing that slot with its own triggers (@).
export { AgentCommands } from "./components/agent-commands"
// The thread's parts, for a host that lays a thread out itself (the orb): the slots, a message, the composer's actions.
export { ComposerSend, ThreadComponentsProvider, ThreadLoadEarlier, ThreadMessage, type ThreadComponents, useThreadComponents } from "./components/assistant-ui/elements/thread.aui"
// The composer's status (Thread's ComposerExtra slot) and the parts a host's own slot composes it from.
export { AgentOptionsMenu, ComposerStatus, ComposerStatusCompact, ConfigOptionPicker, ConfigOptionSwitch, ContextDetails, ContextUsage } from "./components/agent-status"
export type { OnOptionChange } from "./components/agent-status"
export { ThreadList } from "./components/assistant-ui/elements/thread-list.aui"
export { AssistantModal, type AssistantModalProps } from "./components/assistant-ui/elements/assistant-modal.aui"
export { AssistantSidebar } from "./components/assistant-ui/elements/assistant-sidebar.aui"
export { artifactInstructions, ArtifactPanel, Artifacts, artifacts } from "./components/artifacts"
// An artifact's parts, for a host with chrome of its own (its window's title bar): ArtifactPanel is assembled from them.
export {
  ArtifactCopy,
  ArtifactPreviewBody,
  ArtifactPreviewConsole,
  ArtifactPreviewNavigation,
  type ArtifactState,
  ArtifactVersions,
  ArtifactView,
  type ArtifactViewMode,
  ArtifactViewToggle,
} from "./components/artifacts"
export { McpAppPane, type McpAppsClient, McpAppView, type McpAppViewProps, useMcpAppPane } from "./components/mcp-apps"
export { sandboxTransport } from "./sandbox"
// Tabs for a side panel, holding what the host passes (its artifacts, its views); the host keeps which and in what order.
export { type PanelTab, PanelTabs, type PanelTabsProps } from "./components/panel-tabs"
// A host's own interrupt cards answer here, so all open interrupts go back in one resume, as AG-UI resumes a run.
export { useInterruptAnswers, useShowing, useUnanswered } from "./components/interrupt-answers"
export { FileChanges } from "./components/file-changes"
// The agent's sign-in (AgentThread's SignIn slot), for a host's own place for it; `components={{ SignIn: undefined }}` shows none.
// useSignIn is what it runs on, for a host's own panel.
export { type AuthMethod, SignIn, type SignInForm, type SignInLink, useSignIn } from "./components/sign-in"
// An ACP form elicitation's form, for a host's own sign-in panel (useSignIn's form).
export { ElicitationForm } from "./components/elicitation"
export { createGenerativeUI, generativeUI, generativeUIInstructions } from "./components/generative-ui"
export { devGenerativeUI, devGenerativeUIInstructions } from "./components/generative-ui-dev"
