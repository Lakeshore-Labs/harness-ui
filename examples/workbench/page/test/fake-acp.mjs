// Fake ACP agent over stdio, for the workbench browser test: node fake-acp.mjs <key>.
// The prompt text picks the script (a turn is "[hold]", "[approve]" or an echo):
//   [hold]    streams "<key>: partial", waits for the test to create $FAKE_CTL/<key>.release, then
//             streams "<key>: finished". session/cancel ends it early as "cancelled".
//   [approve] asks session/request_permission (Allow once / Reject), then streams "<key>: allowed|rejected".
//   otherwise "<key>: echo <text>".
// Every prompt and cancel is appended to $FAKE_CTL/<key>.log (JSON lines), so the test can see who got what.
import { appendFileSync, existsSync, rmSync } from "node:fs"
import { createInterface } from "node:readline"

const key = process.argv[2]
const ctl = process.env.FAKE_CTL
const log = (entry) => appendFileSync(`${ctl}/${key}.log`, JSON.stringify(entry) + "\n")
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n")
const reply = (id, result) => send({ id, result })

let sessions = 0
let agentId = 0
const turns = new Map() // sessionId -> cancel()
const asked = new Map() // our request id -> resolve(outcome)

const chunk = (sessionId, messageId, text) =>
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } } } })

const until = (done) => new Promise((ok) => { const t = setInterval(() => done() && (clearInterval(t), ok()), 20) })

async function turn(id, { sessionId, prompt }) {
  const text = prompt.map((p) => p.text ?? "").join("")
  log({ prompt: text })
  const messageId = `${key}-msg-${id}`
  let cancelled = false
  turns.set(sessionId, () => (cancelled = true))
  if (text.includes("[hold]")) {
    rmSync(`${ctl}/${key}.release`, { force: true })
    chunk(sessionId, messageId, `${key}: partial`)
    await until(() => cancelled || existsSync(`${ctl}/${key}.release`))
    if (!cancelled) chunk(sessionId, messageId, " finished")
  } else if (text.includes("[approve]")) {
    const toolCallId = `${key}-tool-${id}`
    const rid = ++agentId
    const outcome = new Promise((ok) => asked.set(rid, ok))
    send({
      id: rid,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId, title: `echo ${key}`, kind: "execute", status: "pending", rawInput: { command: `echo ${key}` } },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
    })
    const picked = await outcome
    cancelled ||= picked.outcome !== "selected"
    if (!cancelled) chunk(sessionId, messageId, `${key}: ${picked.optionId === "allow" ? "allowed" : "rejected"}`)
  } else {
    chunk(sessionId, messageId, `${key}: echo ${text}`)
  }
  turns.delete(sessionId)
  reply(id, { stopReason: cancelled ? "cancelled" : "end_turn" })
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line)
  if (m.method === undefined) return asked.get(m.id)?.(m.result?.outcome ?? { outcome: "cancelled" })
  switch (m.method) {
    case "initialize":
      if (process.env.SLOW_ADAPTER === key) return
      return reply(m.id, { protocolVersion: 1, agentCapabilities: { promptCapabilities: {} }, agentInfo: { name: key, version: "0" }, authMethods: [] })
    case "session/new":
      return reply(m.id, { sessionId: `${key}-session-${++sessions}` })
    case "session/list":
      return reply(m.id, { sessions: [] })
    case "session/prompt":
      return void turn(m.id, m.params)
    case "session/cancel":
      log({ cancel: true })
      for (const ask of asked.values()) ask({ outcome: "cancelled" })
      return turns.get(m.params.sessionId)?.()
    default:
      if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: `no ${m.method}` } })
  }
})
