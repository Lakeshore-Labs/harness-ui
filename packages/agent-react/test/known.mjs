// What the client replays check (replay.test.mjs on AG-UI's spec streams, client-check.mjs on our
// bridge's traffic, live), and what react-ag-ui 0.1.11 itself gets wrong: where it gives a live
// thread that differs from the one it restores, or renames a message, for streams that follow
// AG-UI. Lines are the installed build's (node_modules/@assistant-ui/react-ag-ui/dist); quotes are
// 0.1.11's source comments (its source maps) and CHANGELOG. The checks expect exactly these, keyed
// by scenario, so they go red when one changes or a new one appears.

export const shape = (messages) =>
  messages.map((m) => ({
    id: m.id,
    role: m.role,
    parts: (Array.isArray(m.content) ? m.content : []).map((p) => ({
      type: p.type,
      ...(p.toolCallId !== undefined && {
        toolCallId: p.toolCallId,
        toolName: p.toolName,
        ...(p.mcp?.app && { mcp: { app: p.mcp.app } }),
      }),
      ...(p.type === "data" && { name: p.name }),
      ...((p.type === "text" || p.type === "reasoning") && { text: p.text }),
    })),
  }))

// Stable ids: a tool call stays in one message; a message that goes away must not reappear
// under another id (its tool calls, text or activities in a message with a new id).
export function stableIds(snapshots, label = (id) => id) {
  const problems = new Set()
  const owner = new Map() // tool call id -> message id
  let previous = []
  for (const snap of snapshots) {
    for (const m of snap)
      for (const p of m.parts)
        if (p.toolCallId) {
          const was = owner.get(p.toolCallId)
          if (was && was !== m.id)
            problems.add(
              `tool call ${p.toolCallId} moved from message ${label(was)} to ${label(m.id)}`
            )
          owner.set(p.toolCallId, m.id)
        }
    const ids = new Set(snap.map((m) => m.id))
    const before = new Set(previous.map((m) => m.id))
    for (const gone of previous.filter((m) => !ids.has(m.id))) {
      for (const p of gone.parts) {
        const to = snap.find(
          (m) =>
            !before.has(m.id) && // a message that took the gone one's place
            m.role === gone.role &&
            m.parts.some(
              (q) =>
                q.type === p.type &&
                (p.toolCallId
                  ? q.toolCallId === p.toolCallId
                  : p.text !== undefined
                    ? p.text !== "" && q.text?.startsWith(p.text)
                    : q.name === p.name)
            )
        )
        if (to)
          problems.add(
            `message ${label(gone.id)} renamed to ${label(to.id)} (its ${p.type}${p.toolCallId ? ` ${p.toolCallId}` : p.name ? ` ${p.name}` : ""})`
          )
      }
    }
    previous = snap
  }
  return [...problems]
}

// The live and reloaded threads compared: message ids, roles, which message holds each tool call
// and activity, and the MCP app a call shows (its server and resource, which its view's requests
// name). A notice is left out: ACP's notice is "information for the user that is not
// part of session history" (GO_SPEC), so it shows live and is not restored.
// label: an id as failures print it (ids the client generates differ on every run).
const brief = (t, label = (id) => id) =>
  t.map(
    (m) =>
      `${m.role} ${label(m.id)}${m.parts
        .filter(
          (p) =>
            p.toolCallId ||
            (p.type === "data" && p.name !== "agui-activity/acp:notice")
        )
        .map((p) => ` [${p.toolCallId ?? p.name}${p.mcp?.app ? ` app ${p.mcp.app.serverId ?? "?"} ${p.mcp.app.resourceUri}` : ""}]`)
        .join("")}`
  )
export function sameThread(live, reloaded, label) {
  const a = brief(live, label)
  const b = brief(reloaded, label)
  if (JSON.stringify(a) === JSON.stringify(b)) return []
  return [
    `live thread:\n    ${a.join("\n    ")}\n  reloaded thread:\n    ${b.join("\n    ")}`,
  ]
}

const emptyRun =
  "a run with no assistant message of its own (only an interrupt, only a tool result, or stopped) " +
  "keeps the assistant placeholder react-ag-ui inserts under an optimistic id (CHANGELOG 0.0.30: " +
  "'inserts the assistant placeholder under an optimistic id'; AgUiThreadController.js:1780, " +
  "ensureAssistant), which gets a client-only id at the run's end (:1991-1993); AG-UI has no such " +
  "message (an interrupt is a run outcome, a TOOL_CALL_RESULT a tool message of its own), so the " +
  "restored thread hasn't it"
const activityFirst =
  "react-ag-ui adopts a message id only from text-message events and a tool call's parentMessageId " +
  "(CHANGELOG 0.0.30: 'the first time RunAggregator observes one (on TEXT_MESSAGE_START, " +
  "TEXT_MESSAGE_CONTENT, TEXT_MESSAGE_END, or TOOL_CALL_START.parentMessageId)'), and shows an " +
  "activity inside the run's assistant message, so a run whose first event is an activity shows it " +
  "under the placeholder, renamed at the first id; restored, its import puts an activity in the last " +
  "assistant message before it, past the user's message (conversions.js:932-934), though its source " +
  "says 'A surface belongs to the turn that painted it'. AG-UI's activity is a message of its own " +
  "(spec 1.0 events/activity.mdx)"
const activityReplaced =
  "AG-UI 1.0: 'A snapshot for an existing activity replaces its content' (events/activity.mdx), " +
  "and messages accumulate across runs (events/state.mdx); react-ag-ui looks the activity up only " +
  "in the current run's messages (run-aggregator.js:168 buffers, :213 ownerForActivity) and adds a " +
  "copy to the current message, so live the earlier card keeps its old content and the update shows " +
  "beside it until a reload, which shows one updated card"
const parentAfterReasoning =
  "a reasoning record belongs to the assistant record after it (0.1.11's source: 'A reasoning record " +
  "belongs to the assistant record that follows it, which is the binding the export writes and the " +
  "one the reference integrations read back'), so a call after reasoning names a new message; live, " +
  "react-ag-ui keeps a call naming another parent in the message it is streaming " +
  "(run-aggregator.js:194, ownerForMessage), restored it is in that message. pi-02's plain run also " +
  "has an interrupt-only run (emptyRun)"
const toolActivityOrder =
  "AG-UI's assistant message holds its tool calls in one array (toolCalls) and an activity is a " +
  "message of its own after it, so a restored message lists its calls, then their acp:tool " +
  "activities; live, react-ag-ui adds each part as it comes, a call's activity right after it. " +
  "acp:tool renders nothing of its own (the call's line reads it by toolCallId), so the order shows nowhere"
const unparentedSubagent =
  "react-ag-ui 0.1.11 nests a subagent only under its spawning tool call (SUBAGENT_STARTED.parentToolCallId, " +
  "run-aggregator.ts:1525); Claude's foreground Agent has none (ACP links a call to a child only by {type: " +
  "\"session\"} content). Live it folds the child's tool call and text into the parent's assistant message " +
  "(reproduced on a minimal AG-UI stream, no bridge); restored, fromAgUiMessages makes the child's messages " +
  "top-level. The threads differ, but the page doesn't: ui's subagent card (subagents.tsx) takes the child's " +
  "parts out of either shape and draws them in one card, as Zed's does; packages/ui/scripts/subagent-check.mjs " +
  "checks it on claude-37, live and reopened"
export const KNOWN = {
  // Our bridge's traffic, live (client-check.mjs). The run named runN is the client's Nth.
  "pi-04-app-tool": {
    reason: toolActivityOrder,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant toolu_011UdxmKA9bfUrdsEedw2Psf-message [toolu_011UdxmKA9bfUrdsEedw2Psf] [agui-activity/acp:tool] [toolu_01SEyiWUgLHF55g36pMng21u]\n    assistant run2-1\n  reloaded thread:\n    user <client>\n    assistant toolu_011UdxmKA9bfUrdsEedw2Psf-message [toolu_011UdxmKA9bfUrdsEedw2Psf] [toolu_01SEyiWUgLHF55g36pMng21u] [agui-activity/acp:tool]\n    assistant run2-1",
    ],
  },
  "claude-32-steer-app": {
    reason: toolActivityOrder,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant toolu_01BKU2RJWTwt5C8tYPybcXJG-message [toolu_01BKU2RJWTwt5C8tYPybcXJG] [agui-activity/acp:tool] [toolu_018xq2ZXdqKBMapvtBhSWLMV app basic ui://get-time/mcp-app.html] [agui-activity/acp:tool]\n    user run1-3\n    assistant run1-4\n  reloaded thread:\n    user <client>\n    assistant toolu_01BKU2RJWTwt5C8tYPybcXJG-message [toolu_01BKU2RJWTwt5C8tYPybcXJG] [toolu_018xq2ZXdqKBMapvtBhSWLMV app basic ui://get-time/mcp-app.html] [agui-activity/acp:tool] [agui-activity/acp:tool]\n    user run1-3\n    assistant run1-4",
    ],
  },
  "claude-30-mcp-app": {
    reason: toolActivityOrder,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant toolu_01Sn4VuXPM4WhKuP9WVgiKVv-message [toolu_01Sn4VuXPM4WhKuP9WVgiKVv] [agui-activity/acp:tool] [toolu_01SAYdRs32hEUZrgPLZx3QQz app basic ui://get-time/mcp-app.html] [agui-activity/acp:tool]\n    assistant run1-3\n  reloaded thread:\n    user <client>\n    assistant toolu_01Sn4VuXPM4WhKuP9WVgiKVv-message [toolu_01Sn4VuXPM4WhKuP9WVgiKVv] [toolu_01SAYdRs32hEUZrgPLZx3QQz app basic ui://get-time/mcp-app.html] [agui-activity/acp:tool] [agui-activity/acp:tool]\n    assistant run1-3",
    ],
  },
  "claude-27-artifact": {
    reason: toolActivityOrder,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant toolu_014wcvqaFNBeKtMCNhM45tEc-message [toolu_014wcvqaFNBeKtMCNhM45tEc] [agui-activity/acp:tool] [toolu_01Cg2v2TfxnLhCdmYVyEetjf]\n    assistant run2-1\n    user <client>\n    assistant toolu_01MmL763NwbXLPDf7Ejsy1ie-message [toolu_01MmL763NwbXLPDf7Ejsy1ie] [agui-activity/acp:tool]\n    assistant run3-2 [toolu_01FGPN73KMBCw2BFNHte4CTA]\n    assistant run4-1\n  reloaded thread:\n    user <client>\n    assistant toolu_014wcvqaFNBeKtMCNhM45tEc-message [toolu_014wcvqaFNBeKtMCNhM45tEc] [toolu_01Cg2v2TfxnLhCdmYVyEetjf] [agui-activity/acp:tool]\n    assistant run2-1\n    user <client>\n    assistant toolu_01MmL763NwbXLPDf7Ejsy1ie-message [toolu_01MmL763NwbXLPDf7Ejsy1ie] [agui-activity/acp:tool]\n    assistant run3-2 [toolu_01FGPN73KMBCw2BFNHte4CTA]\n    assistant run4-1",
    ],
  },
  "claude-25-instructions": {
    reason: toolActivityOrder,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant toolu_01MmARJaoturA9Lg1cRzX6Q2-message [toolu_01MmARJaoturA9Lg1cRzX6Q2] [agui-activity/acp:tool] [toolu_01XwMLRgDjzB4RBUgUcLWRVX]\n    assistant toolu_01FczDSRNP1NqYVDrWTqrNaK-message [toolu_01FczDSRNP1NqYVDrWTqrNaK]\n    assistant run3-1\n  reloaded thread:\n    user <client>\n    assistant toolu_01MmARJaoturA9Lg1cRzX6Q2-message [toolu_01MmARJaoturA9Lg1cRzX6Q2] [toolu_01XwMLRgDjzB4RBUgUcLWRVX] [agui-activity/acp:tool]\n    assistant toolu_01FczDSRNP1NqYVDrWTqrNaK-message [toolu_01FczDSRNP1NqYVDrWTqrNaK]\n    assistant run3-1",
    ],
  },
  "claude-18-app-tool (reload-mid-turn)": {
    reason: toolActivityOrder,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant toolu_01QFZ8ZJT3yyPYiF4d9bD3DZ-message [toolu_01QFZ8ZJT3yyPYiF4d9bD3DZ] [agui-activity/acp:tool] [toolu_016M1x2Z823g3DvRteUcEwHX]\n    assistant run2-1\n  reloaded thread:\n    user <client>\n    assistant toolu_01QFZ8ZJT3yyPYiF4d9bD3DZ-message [toolu_01QFZ8ZJT3yyPYiF4d9bD3DZ] [toolu_016M1x2Z823g3DvRteUcEwHX] [agui-activity/acp:tool]\n    assistant run2-1",
    ],
  },
  "claude-18-app-tool": {
    reason: toolActivityOrder,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant toolu_01QFZ8ZJT3yyPYiF4d9bD3DZ-message [toolu_01QFZ8ZJT3yyPYiF4d9bD3DZ] [agui-activity/acp:tool] [toolu_016M1x2Z823g3DvRteUcEwHX]\n    assistant run2-1\n  reloaded thread:\n    user <client>\n    assistant toolu_01QFZ8ZJT3yyPYiF4d9bD3DZ-message [toolu_01QFZ8ZJT3yyPYiF4d9bD3DZ] [toolu_016M1x2Z823g3DvRteUcEwHX] [agui-activity/acp:tool]\n    assistant run2-1",
    ],
  },
  "claude-14-context-mcp": {
    reason: toolActivityOrder,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant toolu_01EeEjU7Pn1jMSLGFLo43ybf-message [toolu_01EeEjU7Pn1jMSLGFLo43ybf] [agui-activity/acp:tool] [toolu_01GTQrwc1HyMCkfe5u6m5dy1] [agui-activity/acp:tool]\n    assistant run1-3\n  reloaded thread:\n    user <client>\n    assistant toolu_01EeEjU7Pn1jMSLGFLo43ybf-message [toolu_01EeEjU7Pn1jMSLGFLo43ybf] [toolu_01GTQrwc1HyMCkfe5u6m5dy1] [agui-activity/acp:tool] [agui-activity/acp:tool]\n    assistant run1-3",
    ],
  },
  "claude-13-mcp-app": {
    reason: toolActivityOrder,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant toolu_01BKGhdBWb6FquDpueeF8RAN-message [toolu_01BKGhdBWb6FquDpueeF8RAN] [agui-activity/acp:tool] [toolu_01XYSPbo2qpA11EiD38PDtQc] [agui-activity/acp:tool]\n    assistant run1-3\n  reloaded thread:\n    user <client>\n    assistant toolu_01BKGhdBWb6FquDpueeF8RAN-message [toolu_01BKGhdBWb6FquDpueeF8RAN] [toolu_01XYSPbo2qpA11EiD38PDtQc] [agui-activity/acp:tool] [agui-activity/acp:tool]\n    assistant run1-3",
    ],
  },
  "pi-05-files": {
    reason: toolActivityOrder,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant call_4621674826119754212-message [call_4621674826119754212] [agui-activity/acp:tool] [call_1347409877741099515] [agui-activity/acp:tool] [call_11893313322647746824] [agui-activity/acp:terminal] [agui-activity/acp:tool]\n    assistant run1-4\n  reloaded thread:\n    user <client>\n    assistant call_4621674826119754212-message [call_4621674826119754212] [call_1347409877741099515] [call_11893313322647746824] [agui-activity/acp:tool] [agui-activity/acp:tool] [agui-activity/acp:terminal] [agui-activity/acp:tool]\n    assistant run1-4",
    ],
  },
  "claude-40-subagent-stop": {
    reason: `${unparentedSubagent}; and ${toolActivityOrder}`,
    failures: [
      "stable ids: tool call toolu_019UY8znsX5uD2qUtPDFoxxx moved from message <optimistic> to <client>",
      "stable ids: tool call toolu_01VRYJnEPiUk1WN1stvhnrB5 moved from message <optimistic> to <client>",
      "stable ids: message <optimistic> renamed to <client> (its data agui-activity/acp:subagent)",
      "stable ids: message <optimistic> renamed to <client> (its data agui-activity/acp:session_message)",
      "stable ids: message <optimistic> renamed to <client> (its tool-call toolu_019UY8znsX5uD2qUtPDFoxxx)",
      "stable ids: message <optimistic> renamed to <client> (its data agui-activity/acp:terminal)",
      "stable ids: message <optimistic> renamed to <client> (its data agui-activity/acp:tool)",
      "stable ids: message <optimistic> renamed to <client> (its text)",
      "stable ids: message <optimistic> renamed to <client> (its tool-call toolu_01VRYJnEPiUk1WN1stvhnrB5)",
      "live != reloaded: live thread:\n    user <client>\n    assistant <client> [agui-activity/acp:subagent] [agui-activity/acp:session_message] [agui-activity/acp:session_message] [toolu_019UY8znsX5uD2qUtPDFoxxx] [agui-activity/acp:terminal] [agui-activity/acp:tool] [toolu_01VRYJnEPiUk1WN1stvhnrB5] [agui-activity/acp:terminal] [agui-activity/acp:tool]\n  reloaded thread:\n    user <client>\n    assistant <client> [agui-activity/acp:subagent] [agui-activity/acp:session_message] [agui-activity/acp:session_message]\n    assistant toolu_019UY8znsX5uD2qUtPDFoxxx-message [toolu_019UY8znsX5uD2qUtPDFoxxx] [agui-activity/acp:terminal] [agui-activity/acp:tool]\n    assistant run1-2 [toolu_01VRYJnEPiUk1WN1stvhnrB5] [agui-activity/acp:terminal] [agui-activity/acp:tool]",
    ],
  },
  "claude-37-subagent-approval": {
    reason: unparentedSubagent,
    failures: [
      "stable ids: tool call toolu_017DybnzUJuYkCM2KeEiBUym moved from message <optimistic> to <client>",
      "stable ids: message <optimistic> renamed to <client> (its data agui-activity/acp:subagent)",
      "stable ids: message <optimistic> renamed to <client> (its data agui-activity/acp:session_message)",
      "stable ids: message <optimistic> renamed to <client> (its tool-call toolu_017DybnzUJuYkCM2KeEiBUym)",
      "stable ids: message <optimistic> renamed to <client> (its data agui-activity/acp:terminal)",
      "stable ids: message <optimistic> renamed to <client> (its data agui-activity/acp:tool)",
      "stable ids: message <optimistic> renamed to run2-3 (its data agui-activity/acp:subagent)",
      "stable ids: message <optimistic> renamed to run2-3 (its data agui-activity/acp:terminal)",
      "stable ids: message <optimistic> renamed to run2-3 (its text)",
      "stable ids: message <optimistic> renamed to run2-3 (its data agui-activity/acp:session_message)",
      "live != reloaded: live thread:\n    user <client>\n    assistant <client> [agui-activity/acp:subagent] [agui-activity/acp:session_message] [agui-activity/acp:session_message] [toolu_017DybnzUJuYkCM2KeEiBUym] [agui-activity/acp:terminal] [agui-activity/acp:tool]\n    assistant run2-3 [agui-activity/acp:subagent] [agui-activity/acp:terminal] [agui-activity/acp:session_message]\n  reloaded thread:\n    user <client>\n    assistant <client> [agui-activity/acp:subagent] [agui-activity/acp:session_message] [agui-activity/acp:session_message]\n    assistant toolu_017DybnzUJuYkCM2KeEiBUym-message [toolu_017DybnzUJuYkCM2KeEiBUym] [agui-activity/acp:terminal] [agui-activity/acp:tool]\n    assistant run2-2 [agui-activity/acp:session_message]\n    assistant run2-3",
      "live != reloaded text: assistant run2-3: \"The command succeeded with no error output. It created `sub-check/` and an empty `sub-check/done.txt` in `/work/harness-\" live, \"The subagent reported that the command succeeded with no errors, creating `sub-check/` and an empty `sub-check/done.txt`\" reloaded"
    ],
  },
  "claude-29-file-changes": {
    reason: toolActivityOrder,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant toolu_01LzJ1rkHFWJgXbHG4sS96n5-message [toolu_01LzJ1rkHFWJgXbHG4sS96n5] [agui-activity/acp:tool] [toolu_01GVUnS1T54CeFktm3Ah285C] [agui-activity/acp:tool]\n    assistant run1-3\n  reloaded thread:\n    user <client>\n    assistant toolu_01LzJ1rkHFWJgXbHG4sS96n5-message [toolu_01LzJ1rkHFWJgXbHG4sS96n5] [toolu_01GVUnS1T54CeFktm3Ah285C] [agui-activity/acp:tool] [agui-activity/acp:tool]\n    assistant run1-3"
    ],
  },
  "claude-10-edit": {
    reason: toolActivityOrder,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant toolu_01SS999VnURqfZYAEgzmD9ej-message [toolu_01SS999VnURqfZYAEgzmD9ej] [agui-activity/acp:tool] [toolu_018USY7xXdMdmUs8MjDmR321] [agui-activity/acp:tool]\n    assistant run1-3\n  reloaded thread:\n    user <client>\n    assistant toolu_01SS999VnURqfZYAEgzmD9ej-message [toolu_01SS999VnURqfZYAEgzmD9ej] [toolu_018USY7xXdMdmUs8MjDmR321] [agui-activity/acp:tool] [agui-activity/acp:tool]\n    assistant run1-3"
    ],
  },
  "claude-07-attachments": {
    reason: "assistant-ui's own: its SimpleTextAttachmentAdapter sends an attached text file as a text part (<attachment name=...>, core adapters/attachment.ts), and a restored message lifts only its non-text parts back into attachments (liftNonTextParts), so reloaded the file is the message's text; live, the sent message keeps the attachment",
    failures: [
      "live != reloaded text: user <client>: \"In one sentence each: what is in the image, and what does the text file say? No tools.\" live, \"In one sentence each: what is in the image, and what does the text file say? No tools.\\n<attachment name=\\\"README.md\\\">\\n# d\" reloaded"
    ],
  },
  "claude-06-stop": {
    reason: emptyRun,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant <client>\n  reloaded thread:\n    user <client>"
    ],
  },
  "claude-08-mcp": {
    reason: `${emptyRun}; and ${toolActivityOrder}`,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant toolu_01Si5tDCrPZit9R23xB5hLgZ-message [toolu_01Si5tDCrPZit9R23xB5hLgZ] [agui-activity/acp:tool] [toolu_013WBjK7XBJbE4qqhn4uCXpF] [agui-activity/acp:tool]\n    assistant toolu_01MZ9hdCe37qaDp4wFNBFjSd-message [toolu_01MZ9hdCe37qaDp4wFNBFjSd] [agui-activity/acp:tool]\n    assistant <client>\n    assistant run4-2\n  reloaded thread:\n    user <client>\n    assistant toolu_01Si5tDCrPZit9R23xB5hLgZ-message [toolu_01Si5tDCrPZit9R23xB5hLgZ] [toolu_013WBjK7XBJbE4qqhn4uCXpF] [agui-activity/acp:tool] [agui-activity/acp:tool]\n    assistant toolu_01MZ9hdCe37qaDp4wFNBFjSd-message [toolu_01MZ9hdCe37qaDp4wFNBFjSd] [agui-activity/acp:tool]\n    assistant run4-2",
    ],
  },
  "claude-15-compact-suggest": {
    reason: activityFirst,
    failures: [
      "stable ids: message <optimistic> renamed to <client> (its data agui-activity/acp:compaction)",
    ],
  },
  "pi-08-compact-reload": {
    reason:
      `${activityFirst}; and the first run opens on reasoning, which is no event react-ag-ui adopts ` +
      "an id from (the same CHANGELOG line), so it is shown under the placeholder too, renamed at the text's id",
    failures: [
      "stable ids: message <optimistic> renamed to run1-2 (its reasoning)",
      "stable ids: message <optimistic> renamed to <client> (its data agui-activity/acp:compaction)",
    ],
  },
  "claude-33-deny-terminal": {
    reason: `${activityFirst}; and ${activityReplaced}`,
    failures: [
      "stable ids: message <optimistic> renamed to run2-2 (its data agui-activity/acp:terminal)",
      "live != reloaded: live thread:\n    user <client>\n    assistant toolu_01VKoDg3PrMctoVtvar1KpbP-message [toolu_01VKoDg3PrMctoVtvar1KpbP] [agui-activity/acp:terminal] [agui-activity/acp:tool]\n    assistant run2-2 [agui-activity/acp:terminal]\n  reloaded thread:\n    user <client>\n    assistant toolu_01VKoDg3PrMctoVtvar1KpbP-message [toolu_01VKoDg3PrMctoVtvar1KpbP] [agui-activity/acp:terminal] [agui-activity/acp:tool]\n    assistant run2-2",
    ],
  },
  "claude-36-stop-terminal": {
    reason: `${activityFirst}; and ${activityReplaced}`,
    failures: [
      "stable ids: message <optimistic> renamed to <client> (its data agui-activity/acp:terminal)",
      "live != reloaded: live thread:\n    user <client>\n    assistant toolu_01NuKfphUddJN3BatPKJ2md2-message [toolu_01NuKfphUddJN3BatPKJ2md2] [agui-activity/acp:terminal] [agui-activity/acp:tool]\n    assistant <client> [agui-activity/acp:terminal]\n  reloaded thread:\n    user <client>\n    assistant toolu_01NuKfphUddJN3BatPKJ2md2-message [toolu_01NuKfphUddJN3BatPKJ2md2] [agui-activity/acp:terminal] [agui-activity/acp:tool]"
    ],
  },
  "codex-02-approve": {
    reason: `${activityFirst}; and ${activityReplaced}`,
    failures: [
      "stable ids: message <optimistic> renamed to run2-2 (its data agui-activity/acp:terminal)",
      "live != reloaded: live thread:\n    user <client>\n    assistant run1-1 [exec-18e5e68e-2690-44ef-8769-a33837fe3a1f] [agui-activity/acp:terminal] [agui-activity/acp:tool]\n    assistant run2-2 [agui-activity/acp:terminal]\n  reloaded thread:\n    user <client>\n    assistant run1-1 [exec-18e5e68e-2690-44ef-8769-a33837fe3a1f] [agui-activity/acp:terminal] [agui-activity/acp:tool]\n    assistant run2-2"
    ],
  },
  "codex-03-deny": {
    reason: activityFirst,
    failures: [
      "stable ids: message <optimistic> renamed to <client> (its data agui-activity/acp:terminal)",
      "live != reloaded: live thread:\n    user <client>\n    assistant run1-1 [exec-56c6bb17-fa03-4149-884d-5e31c006ef8e] [agui-activity/acp:terminal] [agui-activity/acp:tool]\n    assistant <client> [agui-activity/acp:terminal]\n  reloaded thread:\n    user <client>\n    assistant run1-1 [exec-56c6bb17-fa03-4149-884d-5e31c006ef8e] [agui-activity/acp:terminal] [agui-activity/acp:tool]"
    ],
  },
  "pi-02-ask": {
    reason: `${parentAfterReasoning}; and ${toolActivityOrder}`,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant run1-1 [call_3797428905296870258] [agui-activity/acp:tool]\n    assistant <client>\n    assistant run3-2\n  reloaded thread:\n    user <client>\n    assistant run1-1\n    assistant call_3797428905296870258-message [call_3797428905296870258] [agui-activity/acp:tool]\n    assistant run3-2",
    ],
  },
  "scripted-notice-suggestion": {
    reason: activityFirst,
    failures: [
      "stable ids: message <optimistic> renamed to <client> (its data agui-activity/acp:compaction)",
      "stable ids: message <optimistic> renamed to <client> (its data agui-activity/acp:notice)",
    ],
  },
  "scripted-url-elicitation": {
    reason: emptyRun,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant <client>\n    assistant run2-1\n  reloaded thread:\n    user <client>\n    assistant run2-1"
    ],
  },
  // AG-UI's spec streams (replay.test.mjs).
  "spec-activity-replace": {
    reason: activityReplaced,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant msg-1 [agui-activity/PLAN]\n    user <client>\n    assistant msg-2 [agui-activity/PLAN]\n  reloaded thread:\n    user <client>\n    assistant msg-1 [agui-activity/PLAN]\n    user <client>\n    assistant msg-2"
    ],
  },
  "spec-resume-tool-call": {
    reason: emptyRun,
    failures: [
      "live != reloaded: live thread:\n    user <client>\n    assistant msg-1 [tc-001]\n    assistant <client>\n  reloaded thread:\n    user <client>\n    assistant msg-1 [tc-001]"
    ],
  },
}
