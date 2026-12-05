# Four harnesses in one workspace

The proposed `examples/workbench` is a single-user, local example for Claude Code, Codex, Pi and Antigravity. Start it with one command after installing and signing in to the harnesses. Open one address, send the same question to all four, watch the replies arrive together, then follow up with any one of them.

## The workspace

The desktop view puts four named conversations in a two-by-two grid. A compact header on each pane shows which harness is speaking and whether it is working, waiting for the user, or unavailable. A focus control gives one conversation the full window. On narrow screens a tab for each harness keeps text readable and shows which conversation needs attention. Changing the view keeps the runs active. The visual design uses a warm neutral canvas, ink-colored type, fine borders and a small identifying color beside each harness name.

A common composer shows its recipients on the send button. Sending to all starts one independent turn per available, idle recipient. Each pane also has its own follow-up, Stop and approval controls. An unavailable recipient or a failed send is shown by name. Retrying one send leaves the other conversations alone. The app sends only text the user submits to those recipients. Replies and approvals stay in their originating conversation.

## How it runs

The reference desktop in `examples/host/page/chat.tsx` mounts one `AgentProvider` and `AgentThread` against one agent URL. The workbench mounts that same pair once per harness and sends through each selected thread's ordinary assistant-ui runtime. Each backend uses `agent.New` and `server.Handler`. The host launches three ACP adapters and `agy acp` with their normal local sign-ins. Each starts in its own working directory to avoid accidental concurrent edits to the same file. A working directory is a starting location, not a sandbox.

Give each harness a separate loopback listener so its run and state streams have their own browser connection allowance on HTTP/1.1. The host checks request hosts and accepts browser API requests only from the workbench origin. Page automation is disabled in the four chats. The example owns child-process shutdown. The harnesses keep their own histories and credentials.

A single thread with an agent picker would hide three live answers. A shared group chat would forward one provider's output to the others. Four independent conversations make comparison and individual follow-up possible with the existing protocols.

## Acceptance

- A browser test sends a distinctive prompt once to each of four test harnesses and observes all four streaming before any finishes.
- A follow-up, Stop or permission decision reaches only the named thread. An unavailable harness leaves the other three usable.
- The desktop grid, full-width conversation and phone tabs can be operated by keyboard. Switching views preserves in-flight work.
- Exercise the real adapters and report separately which complete a live prompt and which require installation or interactive sign-in.
