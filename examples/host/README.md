# examples/host

A complete host for several people, in its own Go module:

- Its people are [databox](https://github.com/Lakeshore-Labs/databox)'s sample people (Maya Okafor,
  Daniel Reyes and Sam Lindqvist, `sample.People`), with no passwords: a page asks who you are, and
  the one chosen is a cookie, as databox's demo does it. A request that names no one is answered 401
  by the agent's routes, `/storage/`, `/me` and voice, and is shown that page in place of any other
  (`/choose` shows it too). Anyone who reaches the host can be anyone, so it listens on this machine
  alone: `-addr` is `127.0.0.1:8100` by default, and an address that is not loopback is refused, as
  databox's demo refuses one.
- `server.Threads` and a thread ownership check: each person lists and opens only their own threads.
- One Pi Durable engine for everyone (an engine that ends by itself ends the host, as
  `pi-durable-go` asks), with one key for each model provider, everyone's, read from the variable
  pi-ai reads it from (pi-durable-go's `Config.KeyEnv`): `GEMINI_API_KEY` for `google/...`,
  `ANTHROPIC_API_KEY` for `anthropic/...`, `OPENAI_API_KEY` for `openai/...`. Models by pi-ai's
  catalog names, e.g. `google/gemini-3-flash-preview`.
- The page's four generative UI tools (`render_spec`, `show_widget`, `read_me`, `edit_widget`) are
  offered to the model with every request (pi's `toolExposure` "direct"); its other tools, the
  browser tools, stay behind `tool_search`, since offered all at once they drew the model away from
  the chart tools.
- A per-session computer (`pi-durable-go`'s per-session `Environment`, closed with the session; an
  idle session keeps its computer until it is closed), with the person's home at `/home/<id>`
  (`/home/maya`), the same in all their sessions and used as their working directory
  (`agent.Options.CwdFor`). A computer includes everything the `computer` module offers: its extra
  commands (PDFs), `python3` (the module's own CPython for WASI, with matplotlib and Pillow), and
  `curl` restricted to the URL prefixes `-curl` lists (never a private or loopback address).
- databox's sample storages, on fake servers it starts in this process at each start (`sample.Start`,
  the Archive's files under `-session-dir/sample-archive`), added through the host's databox library
  with the sample's owners: Company documents and the read-only Archive are everyone's, Maya's files
  Maya's, Client work Sam's. Each storage a person may see is a folder of `~/files` in their
  computers, so the agent reads and writes it with the shell and Python, and databox's routes
  (WebDAV, uploads) are at `/storage/`. A storage may connect only to the sample servers' addresses,
  as in databox's demo, so a storage a person adds (theirs alone) is one more on those servers.
  Whose each storage and thread is is kept in memory. The servers are new at each start, so no
  storage from an earlier start reaches anything: a start removes every storage but the homes from
  `-session-dir/storage` before it adds the sample's again.
- A second page at `/desktop/`: the [desktop](https://github.com/Lakeshore-Labs/desktop) with
  databox's Files app (every storage in a sidebar, the file browser beside it, and Add storage) and
  each storage as an app, the person's `~/Desktop` as its icons and the chat in its right sidebar,
  whose agent gets the desktop's tools (WebMCP). The person's home is also the mount `Home` of their
  databox namespace, their folder of a `local` storage over the homes (which follows no symbolic
  link; at `/storage/` a storage named `Home`, in any case, is renamed `Home (2)`), and their
  computers mount that same folder through databox, so each sees the other's writes at once; the page
  lists `/Home/Desktop` over `/storage/`; `GET /me` answers
  `{"name": "<id>", "desktop": "/Home/Desktop"}`. The homes storage is found again at each start by
  its folder, so a home outlives a restart and a moved `-session-dir`. A person's home is written
  with databox's sample home files (`Welcome.md`, `Desktop/Read me.md`, `Notes/`,
  `scripts/summarize_revenue.py`) once, when it is not there yet.
- Artifacts in the chat (`page/chat.tsx`): a card the person opens becomes a tab under the thread
  (harness-ui's `PanelTabs`), in the order they were opened, labelled with the artifact's title; closing
  a tab shows its neighbour.
- A Terminal app on the desktop: the person's own computer (one each, made as a session's is, closed when the host stops) at a prompt in their home, `computer.TerminalHandler` at `/computer/terminal` behind the person and a same-origin check, drawn by `@lakeshore-labs/computer-react`; a command's end refreshes the listings, so a file it writes on `~/Desktop` is an icon.
- No MCP tools per person: this example gives the agent none of its own beyond the computer and the
  page's tools.

## Choose a harness in the main chat

Open `/`, choose a demo person, then select a harness. The picker checks the host’s PATH for
`codex-acp`, `claude-agent-acp`, `openma-pi-acp` and `agy` (launched with `acp`).
Choosing one connects its adapter in the host’s working directory. The first message creates the
chat thread. Each assistant reply shows the selected harness’s logo and name. **New Thread** opens the harness picker, and a saved chat URL reopens the same
harness and thread. Local adapters use their own credentials and local account. Stopping the host normally also stops its adapters. If the host is forcibly killed, an adapter that ignores closed stdin may need to be stopped separately. Passing `-model`
also offers the original in-process Pi Durable harness with the demo computer and storage.

From the repository root, build the main chat before compiling the host. To use the adapters
installed under `dev/` alongside commands already on PATH:

```sh
npm ci --prefix dev
pnpm --filter web build
(cd examples/host && PATH="$PWD/../../dev/node_modules/.bin:$PATH" go run .)
```

The main page uses the full AgentChat, including thread history, artifacts, generative UI, MCP
app views and page tools. The composer shows controls for the selected harness’s capabilities,
including sign-in, configuration, approvals, slash commands and attachments. Voice uses the
host’s voice settings below. Use **Chat layout** to switch among the full page, sidebar and modal demos. The desktop at `/desktop/` uses the embedded Pi Durable agent.

The Codex, Claude Code and Antigravity logos come from [Lobe Icons](https://github.com/lobehub/lobe-icons)
under the [included MIT license](assets/logos/LICENSE-LobeHub). The Pi logo comes from
[Pi](https://pi.dev/favicon.svg).

## The desktop page

`page/` is a Vite app of the pnpm workspace, embedded in the host from `page/dist` when the host is
compiled, as `apps/web` is in the CLI (`make build` builds neither the host nor its page). Build it
before the host:

```sh
pnpm install && pnpm --filter host-desktop build
```

Without it the host still builds, and `/desktop/` has no page.

## Run it

`examples/host` embeds `pi-durable-go`: until it is public, building it needs
`GOPRIVATE=github.com/Lakeshore-Labs` and git access to it.

```sh
cd examples/host && GEMINI_API_KEY=... go run . -model google/gemini-3-flash-preview[,...] \
  [-addr 127.0.0.1:8100 (loopback only)] [-session-dir sessions] [-curl https://en.wikipedia.org/,...] \
  [-system-file instructions.md] [-elevenlabs-key-env ELEVENLABS_API_KEY] [-elevenlabs-agent <id>]
```

Open `/desktop/` (or `/` for the chat alone) and choose who you are. Maya sees her Home (with
`Welcome.md` and `scripts/summarize_revenue.py`), Maya's files, Company documents and the Archive as
apps; Sam sees Client work instead of Maya's files; Daniel the shared two alone. The link at the end
of the desktop's bar chooses another person. The agent works in the person's home: a file it saves
in `~/Desktop` is an icon on their desktop.

For voice configuration (`-elevenlabs-key-env`, `-elevenlabs-voice`, `-elevenlabs-agent`), see
[packages/voice/README.md](../../packages/voice/README.md).
