# dev

Development only, not part of the library: the ACP adapters the dev host runs, live and in
recordings. A host project installs and runs its own (the library takes the adapter's stdio).

| Adapter | npm package | Runs |
|---|---|---|
| `claude-agent-acp` | `@agentclientprotocol/claude-agent-acp` | Claude Code |
| `codex-acp` | `@agentclientprotocol/codex-acp` | Codex |
| `openma-pi-acp` | `@openma/pi-acp` | Pi (`@earendil-works/pi-coding-agent`) |

Also here: two MCP servers some scenarios use, `workspace/` (the agents' working directory;
only its README is kept), and, uncommitted, `.claude-config/`, `.pi-agent/` and `.codex-config/` (the harnesses'
own config, so recordings don't read the user's).

```sh
npm ci --prefix dev                      # install the adapters
set -a; . ../.env; set +a                # API keys (ANTHROPIC_API_KEY, OPENAI_API_KEY...)
export CLAUDE_CONFIG_DIR=$PWD/dev/.claude-config

# live: the bridge with Claude for apps/web (its dev server proxies /agent to :8100)
go run ./cmd/harness-ui -addr :8100 -cwd dev/workspace -- dev/node_modules/.bin/claude-agent-acp

# record a scenario through the bridge (traffic/record.sh), then point the app at :9100
CWD=dev/workspace traffic/record.sh <scenario> 8100 $PWD/dev/node_modules/.bin/claude-agent-acp
```
