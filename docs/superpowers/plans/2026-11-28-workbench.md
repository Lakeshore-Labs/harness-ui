# Workbench implementation plan

Use the [approved design](../specs/2026-11-28-multi-harness-example.md) for the workspace.

1. In examples/workbench, test the host's loopback and origin checks, adapter startup failure and shutdown. Start one ACP process per harness with a distinct working directory and serve the library's thread handler on its own loopback port. Serve a directory of the built page and the list of harnesses from the main listener.
2. In examples/workbench/page, build a React page around four mounted AgentProviders. Register each runtime with the shared composer, use native thread approval and cancel controls, and keep running threads mounted during layout changes. Expose failures and individual retry.
3. Test the built page with four scripted ACP processes in Chromium. Exercise concurrent partial responses, follow-up routing, approvals, Stop, focus, phone tabs and a missing adapter. Run a benign live prompt with the available local sign-ins and document the launch command and prerequisites.
