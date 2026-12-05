# Agent workbench

Run Claude Code, Codex, Pi and Antigravity side by side in one local browser window. The shared prompt starts an independent turn for each selected, ready agent. Use the composer, Stop button and permission cards inside a conversation to direct that agent individually. Focus a pane for a longer reply. On a phone, use the agent tabs. Switching views keeps every run connected.

## Run

From the repository root, install the three npm adapters once. Install the Antigravity CLI separately. Claude Code and Codex can be signed in from their panes (below), or keep using their own logins (`codex login`, Claude Code's login or OAuth token). Antigravity signs in with `agy acp --login`. Pi reads its provider credentials from its own configuration or environment. For Pi, the adapter also accepts `PI_ACP_MODEL=provider/model` when starting the workbench.

```sh
npm ci --prefix dev
make workbench
```

Open the printed address, normally `http://127.0.0.1:8124`. If an adapter is missing, the others can run. Install it on the host's PATH and choose **Retry connection** on its pane. A signed-out agent shows its own ways to sign in above its composer: Codex's ChatGPT device code (the code, and a button that opens the page to enter it), or Claude's subscription or Console login, which the workbench runs as the adapter's own login command (open the page it gives; if it asks for a code, paste it in the field). Codex asks as soon as its pane opens; Claude, when it receives its first message. Signed in, send the message again.

By default the four working directories are under `~/.harness-ui/workbench`, one each for `claude`, `codex`, `pi` and `agy`. Supply a parent directory containing those folders to work on your own files. The harnesses run as your local user with their normal permissions.

```sh
make workbench WORKBENCH_ARGS="-workspace /path/to/projects -addr 127.0.0.1:8125"
```

The host serves the page on loopback and creates one additional loopback listener per harness so their long-lived HTTP/1.1 streams can run together. It accepts browser API requests from the printed page's origin. A refresh opens a new workbench view. Each harness owns its session history. Press Ctrl+C in the terminal to stop the host and its adapters.

## Tests

Build the page once before the browser tests. They run in local Chrome and start four scripted ACP processes in temporary directories. They exercise overlapping responses, recipient selection, approvals, cancellation, missing adapters and phone navigation.

```sh
go test -race ./examples/workbench
pnpm --filter harness-workbench build
pnpm --filter harness-workbench test:browser
```
