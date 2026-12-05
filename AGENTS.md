# Working on harness-ui

harness-ui is a reusable library: a Go bridge from ACP to AG-UI, plus React packages built on
assistant-ui. Hosts such as appbox use it, but it knows nothing about any of them. Start with
`README.md` for usage and layout, and `GO_SPEC.md` for how each ACP message maps to AG-UI and why.

## Principles

- **Mechanical, not invented.** Every behaviour is a faithful mapping of ACP, AG-UI or MCP. Anything
  the references don't give, a new shape, a field or logic of our own (an inference, a merge, a
  rule we derive), is put to the user, with what the reference does instead, before any code. When unsure, read the spec and the
  reference client's source (react-ag-ui, assistant-ui), and say which parts you observed and
  which you inferred.
- **Reference first, end to end.** Before proposing a behaviour or a fix, show the reference doing
  it: a recording of the reference harness (Claude's adapter) or client, or its source with a line
  number. Then trace the path through every protocol it crosses (page → AG-UI → bridge → ACP or
  MCP → agent) and name the field it travels in at each hop. A report of a problem from a host or
  another session is a lead, not a design: reproduce it against the reference before choosing
  where the fix lives.
- **Almost trivial.** Simplicity is the goal: standard Go library practice (function hooks in the
  `httputil.ReverseProxy` style, the principal in `ctx`) and standard React. Mechanism lives here
  and policy lives in the host: ownership, sign-in and storage layout belong to `examples/host`
  or appbox.
- **Proof by recording.** A behaviour change comes with a test that goes red without it, ideally
  a recording of real traffic (README, "Tests").

## Gotchas

- **The CLI and the host embed the web build when they're compiled**, so build `apps/web` first.
  `make build` does that. A hand-run `go build` keeps serving the old UI.
- **`examples/host` is its own Go module**, so run it from `examples/host`.
- **The client replays (`TestClientReplay`, and `pnpm --filter @harness-ui/react test` for the spec
  streams) need `pnpm install` and Node 22.18+**, which runs `src/*.ts` as is. `SCENARIO=<name>`
  runs one; `CLIENT_TRACE=1` prints the thread when a step times out.
- **`TestReplay` needs node and `npm ci --prefix traffic`.** Without them it fails in a fresh
  checkout or worktree.
- **Start browser recordings from `about:blank`.** A stale tab polling an old server pollutes them.
- **react-ag-ui:**
  - it sends `metadata.custom` as the message's metadata;
  - it runs every frontend tool call it's shown that has no result;
  - it never runs a call that an interrupt names, even once that's allowed.

  So a page-tool call is shown only once its MCP call arrives (PR #7), and an approval card is
  never tied to one (PR #13).
- **Encode forwarded MCP params with `SetEscapeHTML(false)`**, because `json.Marshal` escapes HTML.
- **Project skills aren't in git.** `npx skills install` restores them from `skills-lock.json`.
- **Recordings carry no personal data.** The taps scrub emails and home paths as they record
  (`traffic/scrub.mjs`), and `TestNoPrivateData` fails on anything that gets in another way.
- **zsh doesn't split `$VAR` into words.** Use explicit arguments or `xargs`.

## Running real harnesses

- **Claude Code:** unset `ANTHROPIC_API_KEY`, then use OAuth:
  `CLAUDE_CODE_OAUTH_TOKEN="$(cat ~/.agentbox/accounts/<account>/oauth-token)"
  CLAUDE_CONFIG_DIR=$PWD/dev/.claude-config`.
- **The model keys are in this checkout's `.env`** (gitignored; a worktree reads the main checkout's,
  `~/Work/Lakeshore-Labs/harness-ui/.env`). Pi Durable tests and recordings use Gemini (`GEMINI_API_KEY`),
  not the Anthropic key. Read just the line you need (`grep '^GEMINI_API_KEY=' .env`), and never print it.
- **Global installs and `~/.claude`** stay as they are.

## Delegating

Reviews, mechanical changes and test runs go to **worker lanes**: headless `claude -p` runs on
another of the user's accounts, each in its own worktree. Follow
`~/Work/Lakeshore-Labs/appbox/.claude/skills/spawning-worker-lanes`, and review each diff before
merging. Subagents run Sonnet, never Haiku.

## Related repos

- **`Lakeshore-Labs/pi-durable-go`:** Pi Durable, a harness in Go. Only `examples/host` embeds it
  (in-process, through `agent.New`'s ACP stream) and pins it by commit; the library and the CLI
  know no harness.
- **`docs/research/`:** the survey from before this repo existed, covering other hosts and
  harness interfaces.

## Open work

Tracked in GitHub issue #12. Known edge: pressing Stop while a new thread is being created may
still create and run it.
