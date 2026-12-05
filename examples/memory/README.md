# Memory across sessions

One ACP agent behind the chat UI, with memory: every session in the working directory is recorded,
and a later session can search what an earlier one said and reopen the original message. Start it
a second time on the same journal with another harness, and that harness recalls what the first
was told. The memory is [acp-memory](https://github.com/Lakeshore-Labs/acp-memory).

## Run

From the repository root, build the UI once, then start the host with any ACP agent's command.

```sh
make build
cd examples/memory
go run . -cwd ~/my-project -db ~/my-project.sqlite -- npx -y @agentclientprotocol/claude-agent-acp
```

Open `http://localhost:8130`. Tell the agent something, start a new thread, and ask for it. To see
one harness recall another's session, run a second host on the same journal and folder:

```sh
go run . -addr :8131 -cwd ~/my-project -db ~/my-project.sqlite -- npx -y @agentclientprotocol/codex-acp
```

The module is its own, as `examples/host` is: `acp-memory` and its SQLite driver are this
example's dependencies and not the library's.

## How it fits

The bridge is not changed, and knows nothing of memory. Two things it already leaves to the host
are enough:

- **The agent's stream.** `agent.New` takes the stream from the host, so the host wraps it in a
  `memory.Tap` first. Every byte passes through as it was, and the prompts, replies and tool calls
  are recorded on the side.
- **The session's MCP servers.** `agent.Options.Open` returns the servers a session gets, so the
  host returns the memory tools of the working directory, connected in memory and served to the
  agent over ACP. An agent that takes no MCP servers over ACP is recorded, and gets no tools.

`remember` in `main.go` is all of it.

A host that is not written in Go, or the `harness-ui` command as it is, uses the two commands
`acp-memory` ships instead: one started in place of the agent to record it, one named with `-mcp`
to serve the tools.

```sh
go install github.com/Lakeshore-Labs/acp-memory/sqlite/cmd/acp-memory-sqlite@latest
bin/harness-ui -cwd "$PWD" -mcp "memory acp-memory-sqlite -db $HOME/journal.sqlite -cwd $PWD" \
  -- acp-memory-sqlite -db "$HOME/journal.sqlite" -- npx -y @agentclientprotocol/claude-agent-acp
```

## Test

```sh
go test -race ./...
```

A scripted ACP agent is told a code in one thread. In a second thread it calls `sessions_search`
over ACP, as a model would, and the test passes when the answer the page receives holds the code
and the journal holds both threads.
