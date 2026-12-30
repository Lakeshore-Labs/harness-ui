// The agent's runtime for everything under it: wrap the app (or the part with agent UI) once,
// then place any layout inside (AgentThread, AgentChat's, a sidebar, a modal...).
//   <AgentProvider url="/agent" fetch={authedFetch}>...</AgentProvider>
// Children always render, the thread too: a new one is created at its first message. The app's own tools
// (assistant-ui's useAssistantTool) mount inside it, where the agent can call them.
import { AssistantRuntimeProvider, AuiConfig, type SuggestionConfig, Suggestions, type Toolkit, Tools, unstable_Interactables, useAssistantInstructions } from "@assistant-ui/react"
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react"
import { type AgentOptions, useAgentRuntime, useThreadState } from "@harness-ui/react"
import { AcpActivities } from "@harness-ui/ui/components/acp-content"
import { APP_TOOL_PREFIX } from "@harness-ui/ui/components/app-bridge-tools"
import { type McpAppsClient, type McpAppsSandboxUrl, McpAppsProvider, useMcpApps } from "@harness-ui/ui/components/mcp-apps"
import { InterruptAnswersProvider } from "@harness-ui/ui/components/interrupt-answers"
import { SubagentsProvider } from "@harness-ui/ui/components/subagents"
import { TooltipProvider } from "@harness-ui/ui/components/tooltip"
import { pageContext, pageTools, useWebMcpTools } from "@harness-ui/ui/page/tools"

type Agent = ReturnType<typeof useAgentRuntime>
const AgentContext = createContext<Agent | null>(null)

/** The provider's agent: its thread, error and `reconnecting` (the state stream). */
export function useAgent() {
  const agent = useContext(AgentContext)
  if (!agent) throw new Error("useAgent must be used inside AgentProvider")
  return agent
}

export type AgentProviderProps = AgentOptions & {
  children?: ReactNode
  /** The welcome screen's starter prompts; the agent's own suggestions there otherwise. */
  suggestions?: SuggestionConfig[]
  /** The app's tools as an assistant-ui toolkit (its docs: Defining Tools), e.g. `generativeUI`. */
  toolkit?: Toolkit
  /** assistant-ui's interactables scope (its docs: Interactable Tool UIs), which interactable tools
   *  such as `artifacts` need. */
  interactables?: boolean
  /** MCP Apps (a tool's own UI, drawn in its answer), each view in the ext-apps SDK's AppBridge:
   *  the app's resource and its calls go to the thread's route, `${url}/threads/{id}/mcp-apps`
   *  (assistant-ui's docs: MCP Apps, "Route handler"), which reaches that thread's own MCP servers.
   *  What an app reports of its view (ui/update-model-context), its latest, goes with every run as
   *  a context entry, as pageContext does, and the agent can call the view's own tools while it is shown. */
  mcpApps?: boolean
  /** Where MCP app views load: the host's sandbox proxy page, on an origin other than the page's
   *  (MCP Apps: the host and the sandbox MUST differ), basic-host's SANDBOX_PROXY_BASE_URL, used as
   *  given. Which origin is the host's policy (MCP Apps leaves it to the host): one for every view,
   *  or a function of the view, `({ threadId, serverId, resourceUri }) => url`, that picks one per
   *  thread, server or resource; a view reloads when its URL changes. The Go package sandbox
   *  serves basic-host's page. Without it an app shows a notice in its place. */
  mcpAppsSandboxUrl?: McpAppsSandboxUrl
  /** The host's own MCP client for a view's server, `({ serverId, threadId }) => client`, connected:
   *  the view's resource, toolInfo and requests go through it instead of the thread's route (the
   *  ext-apps SDK's AppBridge forwards them, given the client), and a tool whose
   *  `_meta.ui.visibility` leaves out "app" is refused, as the route refuses it. Asked once per
   *  server in a thread; undefined for a server leaves its views on the route. */
  mcpAppsClient?: McpAppsClient
  /** Page tools, on unless false: the agent reads and works the page the user sees (Playwright MCP's
   *  browser_* tools) and calls the tools the page registers with WebMCP (page/tools.tsx). It leaves
   *  out the chat and any element marked `data-harness-ui-private`. Each run also tells the agent
   *  the page's title and address (pageContext), as a browser agent is told its tab's. */
  pageTools?: boolean
}

export function AgentProvider({ children, suggestions, toolkit: own, interactables, mcpApps, mcpAppsSandboxUrl, mcpAppsClient, pageTools: page = true, ...options }: AgentProviderProps) {
  const webmcp = useWebMcpTools(page)
  // The tools the MCP apps' views provide (mcp-apps.tsx), set by the apps' hook below.
  const [appTools, setAppTools] = useState<Toolkit>({})
  const [fallbacks, setFallbacks] = useState<Toolkit>()
  const toolkit = useMemo<Toolkit | undefined>(
    () => (page || fallbacks || Object.keys(appTools).length ? { ...fallbacks, ...(page && { ...pageTools, ...webmcp }), ...appTools, ...own } : own),
    [page, webmcp, appTools, own, fallbacks]
  )
  const { getRunContext } = options
  // What the MCP apps report of their views, each one's latest (mcp-apps.tsx); read at each
  // run, so the apps' hook, which needs the agent's thread, can come after it.
  const appsContext = useRef<() => { description: string; value: string }[]>(() => [])
  const agent = useAgentRuntime({
    ...options,
    toolkit,
    getRunContext: (input) => [...(page ? [pageContext()] : []), ...appsContext.current(), ...(getRunContext?.(input) ?? [])],
  })
  // assistant-stream leaves a missing tool pending, but answers a disabled frontend tool
  // with an error (toolResultStream.ts). Only cover aliases offered from our toolkit.
  // A host may have registered other tools with useAssistantTool under the same prefix.
  useEffect(() => {
    const { unsubscribe } = agent.agent.subscribe({
      onRunInitialized: ({ input }) => {
        const disabled: Toolkit = {}
        for (const { name } of input.tools) {
          const tool = appTools[name] ?? own?.[name]
          if (name.startsWith(APP_TOOL_PREFIX) && tool?.render) {
            disabled[name] = { type: "frontend", disabled: true, parameters: { type: "object" }, render: tool.render }
          }
        }
        setFallbacks(Object.keys(disabled).length ? disabled : undefined)
      },
    })
    return unsubscribe
  }, [agent.agent, appTools, own])
  // Every MCP app in the thread, through the host's fetch (mcp-apps.tsx).
  const route = mcpApps && agent.threadId ? `${options.url}/threads/${encodeURIComponent(agent.threadId)}/mcp-apps` : undefined
  const { value: apps, runContext } = useMcpApps(route, agent.threadId, agent.fetch as typeof fetch, mcpAppsSandboxUrl, setAppTools, mcpAppsClient)
  useEffect(() => void (appsContext.current = runContext), [runContext])
  return (
    <TooltipProvider>
      <AssistantRuntimeProvider
        runtime={agent.runtime}
        config={AuiConfig({
          ...(suggestions && { suggestions: Suggestions(suggestions) }),
          ...(toolkit && { tools: Tools({ toolkit }) }),
          ...(interactables && { unstable_interactables: unstable_Interactables() }),
        })}
      >
        <AgentContext.Provider value={agent}>
          <ThreadState agent={agent} url={options.url} />
          {options.instructions !== undefined && <Instructions instructions={options.instructions} />}
          <AcpActivities />
          <McpAppsProvider value={apps}>
            <SubagentsProvider agent={agent.agent} threadId={agent.threadId}>
              <InterruptAnswersProvider onError={agent.onError} threadId={agent.threadId}>{children}</InterruptAnswersProvider>
            </SubagentsProvider>
          </McpAppsProvider>
        </AgentContext.Provider>
      </AssistantRuntimeProvider>
    </TooltipProvider>
  )
}

// The thread's state, also between runs (its commands once the session starts, suggestions after
// a turn): inside the runtime provider, where it is set.
function ThreadState({ agent, url }: { agent: Agent; url: string }) {
  useThreadState(url, agent.threadId, agent.fetch, agent.onSuggestions, agent.onError, agent.onReconnecting, agent.opening)
  return null
}

// The app's instructions as model context, which runs send: a session that has them in its system
// prompt leaves them out of the prompt (the backend does), one that takes none gets them this way.
function Instructions({ instructions }: { instructions: string | Promise<string> }) {
  const [text, setText] = useState(typeof instructions === "string" ? instructions : "")
  useEffect(() => {
    let current = true
    void Promise.resolve(instructions).then((t) => current && setText(t))
    return () => {
      current = false
    }
  }, [instructions])
  useAssistantInstructions({ instruction: text, disabled: !text })
  return null
}
