# Pi Durable: facts read in its source (package `@earendil-works/pi-durable`, repo `earendil-works/pi`)

Read in the published package's `dist/` in November 2026. Check against the current source before relying on any of it.

- **Conversation interface** (`src/harness/types.ts`): `submit(draft)` with `whenBusy: "steer" | "followUp" | "reject"`, idempotent on `requestId`; `abort()`; `waitForIdle()`; `watch()` returns the committed view and resumes from an entry; `compact()`; `fork()`. A steer is placed after the current tool round; a follow-up starts the next run.
- **View documents from `watch()`**: `pi.live` (run, current generation, tools, nested tools with call id / parent call id / status / duration, compactions with trigger and blocking flag, compaction failure), `pi.usage` (per model), `pi.inbox` (queued items), `pi.agent`, `pi.provider`.
- **Compaction** (`dist/harness/generation.js`, `compaction.js`): checked before every model request. Context size is the provider-reported tokens of the newest answer plus estimates since. It blocks the turn above `contextWindow - reserveTokens` (16384). It runs in the background above that minus `backgroundTokens` (32768), only if none is running and a cut point exists (`keepRecentTokens` 20000). There is no "compact at N" setting. `harness.waitForTask(id)` waits for one.
- **Tool search**: `createToolSearchExtension()` from `@earendil-works/pi-durable/tool-search` adds a `tool_search {query, limit=8}` tool. A tool marked `deferred: true` is left out of the model's tool list and found by search.
- **Code mode**: `createCodemodeExtension(...)`. The model writes a script that calls tools; deferred tools are found with `searchTools()` inside it. Each script start costs roughly 0.4 s.
- **Storage**: an interface with a JSONL file implementation. It decodes with a strict UTF-8 decoder.
- **Suspension**: a tool can return a park (sleep, or wait on a signal); a signal can be a person's answer.
- **`apps/p2`** in the same repository is the authors' own web host and UI for Pi Durable. Its docs include `questions.md` (one mechanism for approvals, logins and a question tool), `tool-ui.md`, `views.md`, `waiting.md`, `mcp-durable.md`. Only the first pages of the README, `questions.md` and `tool-ui.md` have been read.

Measured once with Gemini Flash on a small tool set: background compaction ran on turns 4 to 6 of a long conversation and early facts survived; with tool search the first request was 11 to 22 KB against 270 KB with every tool listed.
