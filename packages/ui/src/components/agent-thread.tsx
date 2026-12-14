// The agent's thread: assistant-ui's Thread with the ACP pieces in its slots (approvals, questions,
// status, slash commands, messages queued mid-run, the state stream reconnecting, subagents, the files
// an answer changed). Inside AgentProvider; fills its parent, so give it a sized one.
// A slot passed in `components` replaces ours; the rest stay.
import { CircleAlertIcon, XIcon } from "lucide-react"
import { Alert, AlertAction, AlertDescription } from "@harness-ui/ui/components/alert"
import { Button } from "@harness-ui/ui/components/button"
import { useAgent } from "@harness-ui/ui/components/agent-provider"
import { AgentCommands } from "@harness-ui/ui/components/agent-commands"
import { AgentQueue } from "@harness-ui/ui/components/agent-queue"
import { ComposerStatus } from "@harness-ui/ui/components/agent-status"
import { ToolWithApproval } from "@harness-ui/ui/components/approval"
import { AssistantMessageWithElicitation } from "@harness-ui/ui/components/elicitation"
import { FileChanges } from "@harness-ui/ui/components/file-changes"
import { McpAppSlot } from "@harness-ui/ui/components/mcp-apps"
import { ConnectionState } from "@harness-ui/ui/components/assistant-ui/elements/connection-state"
import { SignIn } from "@harness-ui/ui/components/sign-in"
import { Thread, type ThreadComponents, type ThreadProps, useThreadComponents } from "@harness-ui/ui/components/assistant-ui/elements/thread.aui"

// The agent's parts in the thread's slots: AgentThread's, and a host's that lays the thread out itself (the orb).
export const agentComponents = {
  ToolFallback: ToolWithApproval,
  AssistantMessage: AssistantMessageWithElicitation,
  ComposerExtra: ComposerStatus,
  ComposerTriggers: AgentCommands,
  ComposerQueue: AboveComposer,
  FileChanges, // under an answer, the files it changed
  McpApp: McpAppSlot, // an MCP app: in the answer, beside the thread or over it
  SignIn, // the agent's sign-in, when it wants one
} as const satisfies ThreadComponents

export function AgentThread({ components, ...props }: ThreadProps) {
  return (
    // The chat's own UI, which the page tools leave out (page/snapshot.ts); contents: no box of its own.
    <div data-harness-ui-private className="contents">
      <Thread {...props} components={{ ...agentComponents, ...components }} />
    </div>
  )
}

// Above the composer: the state stream reconnecting after a drop, and the queued messages.
function AboveComposer() {
  const { reconnecting, error, dismissError, authRequired } = useAgent()
  const { SignIn: Panel } = useThreadComponents()
  return (
    <>
      {/* The agent wants signing in (ACP auth_required): its sign-in, in place of the failure */}
      {authRequired && Panel && <Panel />}
      {/* The last failure in an open thread (a rename, a delete, a thread not found), until dismissed */}
      {error && !authRequired && (
        <Alert variant="destructive" className="mb-2">
          <CircleAlertIcon />
          <AlertDescription>{error.message}</AlertDescription>
          <AlertAction>
            <Button variant="ghost" size="icon" className="size-6" aria-label="Dismiss" onClick={dismissError}>
              <XIcon className="size-3.5" />
            </Button>
          </AlertAction>
        </Alert>
      )}
      <ConnectionState className="mb-2" phase={reconnecting ? "reconnecting" : "online"} />
      <AgentQueue />
    </>
  )
}
