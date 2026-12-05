import { useAui, useAuiState } from "@assistant-ui/react"
import { AgentProvider, AgentThread, ComposerStatusCompact, ElicitationForm, useAgent, useSignIn, useUnanswered } from "@harness-ui/ui"
import { ArrowUp, Check, ChevronRight, Expand, ExternalLink, Grid2X2, KeyRound, Layers, Radio, RotateCw, ScanLine, Shrink } from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react"
import { createRoot } from "react-dom/client"
import "./style.css"

type Harness = {
  id: string
  name: string
  url: string
  status: "starting" | "ready" | "unavailable"
  error?: string
}
type Activity = "Ready" | "Working" | "Needs input" | "Sign in" | "Reconnecting" | "Check reply"
type Control = { activity: Activity; send: (text: string) => void }
type Register = (id: string, control: Control | null) => void

// A different contour for each agent also identifies it without color.
function Contour() {
  return <div className="contour-field" aria-hidden="true"><div className="contour">
    {Array.from({ length: 19 }, (_, i) => <i key={i} style={{ "--i": i } as CSSProperties} />)}
  </div></div>
}
// The agent's sign-in, in the pane above its composer: its ways to sign in, then the link to open (with
// what the agent says to do there) and any form it asks to be filled in, or, for a terminal sign-in, the page its login opens and a field
// for the code that page gives.
function SignInCard() {
  const s = useSignIn()
  const [code, setCode] = useState("")
  // The example's choice: a terminal login's page is the first link it prints (Claude's prints one).
  const url = s.link?.url ?? s.output.match(/https?:\/\/\S+/)?.[0]
  return <div className="signin" role="group" aria-label={`Sign in to ${s.name ?? "the agent"}`}>
    <div className="signin-head"><span className="pane-mark"><KeyRound size={13}/></span>
      <strong>Sign in to {s.name ?? "the agent"}</strong></div>
    {!s.running ? <>
      {s.failure && <p className="signin-failure" role="alert">{s.failure}</p>}
      {s.methods?.length === 0 && <p className="signin-note">The agent offers no way to sign in here.</p>}
      <div className="signin-methods">{s.methods?.map((m) =>
        <button type="button" key={m.id} onClick={() => void s.start(m)}><b>{m.name}</b>{m.description && <span>{m.description}</span>}</button>
      )}</div>
    </> : <>
      {s.link && <p className="signin-message">{s.link.message}</p>}
      {url && <a className="send signin-open" href={url} target="_blank" rel="noopener noreferrer" onClick={s.accept}>
        Open sign-in page <ExternalLink size={13}/></a>}
      {s.form && <ElicitationForm key={s.form.id} message={s.form.message} schema={s.form.requestedSchema}
        onAnswer={s.submit} onDecline={s.decline}/>}
      {s.asks && <form className="signin-code" onSubmit={(e) => { e.preventDefault(); s.send(code); setCode("") }}>
        <input aria-label="Code" placeholder="Paste the code from the sign-in page" value={code} onChange={(e) => setCode(e.target.value)}/>
        <button type="submit" className="overview">Submit</button>
      </form>}
      <p className="signin-note">Waiting for you to finish signing in…
        <button type="button" className="signin-cancel" onClick={s.cancel}>Cancel</button></p>
      {s.output && <details><summary>Details</summary><pre>{s.output}</pre></details>}
    </>}
  </div>
}
const parts = { Welcome: Contour, ComposerExtra: ComposerStatusCompact, SignIn: SignInCard }

function Conversation({ id, register }: { id: string; register: Register }) {
  const aui = useAui()
  const running = useAuiState((s) => s.thread.isRunning)
  const busy = useAuiState((s) => s.thread.isLoading || s.thread.isDisabled)
  const latest = useAuiState((s) => s.thread.messages.at(-1)?.status)
  const { reconnecting, authRequired } = useAgent()
  const interrupts = useUnanswered()
  const activity: Activity = authRequired ? "Sign in" : interrupts.length ? "Needs input" : running ? "Working" : busy || reconnecting ? "Reconnecting" :
    latest?.type === "incomplete" && latest.reason === "error" ? "Check reply" : "Ready"

  useLayoutEffect(() => {
    register(id, { activity, send: (text) => aui.thread.append({ role: "user", content: [{ type: "text", text }] }) })
    return () => register(id, null)
  }, [id, register, activity, aui])
  return <AgentThread components={parts} autoFocus={false} />
}

function statusOf(h: Harness, control?: Control) {
  if (h.status === "unavailable") return "Unavailable"
  if (h.status === "starting" || !control) return "Connecting"
  return control.activity
}

function Workbench() {
  const [harnesses, setHarnesses] = useState<Harness[]>([])
  const [hostError, setHostError] = useState("")
  const [controls, setControls] = useState<Record<string, Control>>({})
  const [excluded, setExcluded] = useState<string[]>([])
  const [focus, setFocus] = useState("")
  const [mobile, setMobile] = useState("")
  const [prompt, setPrompt] = useState("")
  const [notice, setNotice] = useState("")
  const field = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const res = await fetch("/api/harnesses", { signal: controller.signal })
        if (!res.ok) throw new Error("Could not reach the workbench.")
        setHarnesses(await res.json())
        setHostError("")
      } catch { if (!controller.signal.aborted) setHostError("Connection to the local host lost. Reconnecting…") }
      if (!controller.signal.aborted) timer = setTimeout(refresh, 1600)
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [])
  const register = useCallback<Register>((id, control) => {
    setControls((current) => {
      const next = { ...current }
      if (control) next[id] = control
      else delete next[id]
      return next
    })
  }, [])
  const named = harnesses.filter((h) => !excluded.includes(h.id))
  const ready = named.filter((h) => ["Ready", "Check reply"].includes(statusOf(h, controls[h.id])))
  const connected = harnesses.filter((h) => h.status === "ready").length
  const sendLabel = `Send to ${ready.length} agent${ready.length === 1 ? "" : "s"}`
  const canSend = !!prompt.trim() && !!ready.length && !hostError
  function send() {
    if (!canSend) return
    const skipped = named.filter((h) => !ready.includes(h))
    for (const h of ready) controls[h.id].send(prompt.trim())
    setNotice(skipped.length ? `Skipped ${skipped.map((h) => h.name).join(", ")}.` : "")
    setPrompt("")
    field.current?.focus()
  }
  async function reconnect(h: Harness) {
    try {
      const res = await fetch(h.url + "/connect", { method: "POST" })
      if (!res.ok) throw new Error()
      setHarnesses((all) => all.map((a) => a.id === h.id ? { ...a, status: "starting" } : a))
    } catch { setNotice(`Could not reconnect to ${h.name}.`) }
  }
  const phone = mobile || harnesses[0]?.id
  return <div className="workbench">
    <header className="mast">
      <div className="brand"><span className="mosaic" aria-hidden="true"><i/><i/><i/><i/></span>harness-ui</div>
      <ChevronRight size={14} aria-hidden="true"/><span className="crumb">Examples</span>
      <div className="local"><span className="signal"/>{hostError ? "Disconnected" : "Local workspace"}</div>
    </header>
    <main className="workspace">
      <div className="workspace-head">
        <h1>Agent workbench<span aria-hidden="true">.</span></h1>
        <div className="view-tools">
          <span className="online"><Radio size={15}/>{connected} connected</span>
          {focus && <button type="button" className="overview" onClick={() => setFocus("")} aria-label="Show all agents"><Grid2X2 size={14}/> Overview</button>}
        </div>
      </div>
      <nav className="phone-tabs" aria-label="Conversations">{harnesses.map((h) =>
        <button type="button" key={h.id} data-agent={h.id} aria-pressed={phone === h.id} aria-label={`Show ${h.name}`}
          onClick={() => setMobile(h.id)}><span className="pip"/>{h.name}{statusOf(h, controls[h.id]) === "Needs input" && <b title="Needs input">!</b>}</button>
      )}</nav>
      {hostError && <div role="alert" className="host-error">{hostError}</div>}
      <div className="panes" data-focused={!!focus}>
        {harnesses.map((h) => {
          const status = statusOf(h, controls[h.id])
          return <section key={h.id} role="region" aria-label={h.name} className="pane" data-agent={h.id}
            data-focus-hidden={!!focus && h.id !== focus} data-phone-active={phone === h.id}>
            <div className="pane-head">
              <span className="pane-mark" aria-hidden="true"><span/></span>
              <h2>{h.name}</h2>
              <span className="activity" data-state={status} role="status"><i/>{status}</span>
              <button type="button" className="focus-button" aria-label={focus === h.id ? "Exit focus" : `Focus ${h.name}`}
                title={focus === h.id ? "Exit focus" : "Focus conversation"} onClick={() => setFocus(focus === h.id ? "" : h.id)}>
                {focus === h.id ? <Shrink size={16}/> : <Expand size={16}/>}
              </button>
            </div>
            <div className="thread-body">
              {h.status === "ready" ? <AgentProvider url={h.url} pageTools={false}>
                <Conversation id={h.id} register={register}/>
              </AgentProvider> : <div className="offline">
                {h.status === "starting" ? <><ScanLine size={22}/><span>Connecting to {h.name}…</span></> :
                  <><strong>{h.name} is unavailable</strong><p>{h.error}</p><button type="button" onClick={() => void reconnect(h)}><RotateCw size={13}/> Retry connection</button></>}
              </div>}
            </div>
          </section>
        })}
      </div>
      <form className="broadcast" onSubmit={(e) => { e.preventDefault(); send() }}>
        <div className="broadcast-head"><label htmlFor="broadcast-message"><Layers size={16}/> Shared prompt</label>
          <div className="recipients" role="group" aria-label="Recipients">{harnesses.map((h) =>
            <label key={h.id} data-agent={h.id} title={`Include ${h.name}`}><input type="checkbox" aria-label={h.name} checked={!excluded.includes(h.id)}
              onChange={(e) => setExcluded((old) => e.target.checked ? old.filter((id) => id !== h.id) : [...old, h.id])}/>
              <span className="check"><Check size={10} strokeWidth={3}/></span>{h.name}</label>
          )}</div>
        </div>
        <div className="broadcast-input"><textarea id="broadcast-message" aria-label="Shared prompt" ref={field} value={prompt} rows={1}
          placeholder="Ask your agents…" onChange={(e) => { setPrompt(e.target.value); setNotice("") }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send() } }}/>
          <button className="send" type="submit" disabled={!canSend} aria-label={sendLabel} title={ready.map((h) => h.name).join(", ")}>{sendLabel} <ArrowUp size={15}/></button>
        </div>
        {notice && <p className="send-notice" role="status">{notice}</p>}
      </form>
    </main>
  </div>
}

createRoot(document.getElementById("root")!).render(<Workbench />)
