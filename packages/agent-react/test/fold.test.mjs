// The bridge folds a thread's AG-UI events into the messages a client restores it from
// (internal/agui/messages.go, Messages; testdata/<scenario>.messages.json). AG-UI's own client
// folds the same events into agent.messages (@ag-ui/client's defaultApplyEvents). This checks
// each golden stream through both: where they differ, the bridge's fold is not AG-UI's.
// usage: node --test test/fold.test.mjs (SCENARIO=<name> for one)
import { readFileSync, readdirSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import assert from "node:assert/strict"
import { defaultApplyEvents, AbstractAgent } from "@ag-ui/client"
import { from, EMPTY } from "rxjs"

const testdata = join(dirname(fileURLToPath(import.meta.url)), "../../../internal/agui/testdata")
const lines = (path) => readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))

class Idle extends AbstractAgent {
  run() {
    return EMPTY
  }
}

// AG-UI's fold: each run's events applied in turn to the messages so far.
async function agUiFold(events) {
  const agent = new Idle({ threadId: "t" })
  let messages = []
  const runs = []
  for (const e of events) {
    if (e.type === "RUN_STARTED") runs.push([])
    runs.at(-1)?.push(e)
  }
  for (const run of runs) {
    agent.messages = messages // the reducer starts from the agent's messages
    const input = { threadId: "t", runId: run[0].runId, messages, state: {}, tools: [], context: [], forwardedProps: {} }
    await new Promise((resolve) =>
      defaultApplyEvents(input, from(run), agent, []).subscribe({
        next: (m) => {
          if (m.messages) messages = m.messages
        },
        complete: resolve,
        error: resolve,
      }),
    )
  }
  return messages
}

const scenarios = readdirSync(testdata)
  .filter((f) => f.endsWith(".messages.json"))
  .map((f) => f.replace(/\.messages\.json$/, ""))
  .filter((s) => !process.env.SCENARIO || s === process.env.SCENARIO)

// What the bridge's history adds to AG-UI's fold, on purpose (GO_SPEC):
// - a failed ACP call's tool message carries AG-UI's ToolMessage.error (TOOL_CALL_RESULT has no
//   field for it), so a restored call shows as failed;
// - an MCP App call's tool message carries the app's _meta and structuredContent, from which
//   react-ag-ui restores the app (it reads them off the tool message);
// and leaves out: acp:notice activities (ACP: a notice is "not part of session history").
const ours = (m) => {
  if (m.role !== "tool") return m
  const { error, _meta, structuredContent, ...rest } = m
  return rest
}
const theirs = (m) => !(m.role === "activity" && m.activityType === "acp:notice")

for (const s of scenarios) {
  test(s, async () => {
    const bridge = (JSON.parse(readFileSync(join(testdata, `${s}.messages.json`), "utf8")) ?? []).map(ours)
    const agUi = JSON.parse(JSON.stringify(await agUiFold(lines(join(testdata, `${s}.jsonl`))))).filter(theirs)
    assert.deepEqual(bridge, agUi)
  })
}
