// Signing the agent in when it refuses until then (ACP auth_required), as Zed does
// (conversation_view.rs handle_auth_required, authenticate): the agent's own authMethods (GET /auth).
// An agent method is ACP authenticate (POST /auth), and what the agent asks meanwhile (an
// elicitation/create tied to that request) shows: a link with its message (Codex's device code),
// opening it the user's accept; a form (pi-acp's code to paste), drawn as a thread's is. A terminal method (Claude's) runs the agent's login command on the server
// (POST /auth/terminal), never authenticate (ACP): its output shows as it prints it, and the user
// answers what it asks. Signed in, nothing is resent (Zed's authentication_succeeded).
// useSignIn is that mechanism; SignIn is its plain view, and a host draws its own with the hook,
// mounted while useAgent().authRequired (it reads the methods once, and leaving stops a sign-in).
import type * as React from "react"
import { useEffect, useRef, useState } from "react"
import { KeyRoundIcon } from "lucide-react"
import { useAgent } from "@harness-ui/ui/components/agent-provider"
import { Alert, AlertDescription, AlertTitle } from "@harness-ui/ui/components/alert"
import { Button } from "@harness-ui/ui/components/button"
import { ElicitationForm } from "@harness-ui/ui/components/elicitation"

// What the page reads of the ACP initialize response.
export type AuthMethod = { id: string; name: string; description?: string | null; type?: string }
type InitializeResponse = { authMethods?: AuthMethod[]; agentInfo?: { name: string; title?: string | null } | null }
// What the agent asks during authenticate (ACP elicitation/create), answered by the bridge's id:
// a link to open, as message says, or a form (requestedSchema) to fill in.
export type SignInLink = { id: string; url: string; message: string }
export type SignInForm = { id: string; message: string; requestedSchema: unknown }
// A line of POST /auth or /auth/terminal.
type Line = {
  id?: string
  method?: string
  params?: { mode: string; url?: string; message: string; requestedSchema?: unknown }
  result?: unknown
  error?: { message: string }
  output?: string
}

export function useSignIn() {
  const { agent, fetch, signedIn } = useAgent()
  const [init, setInit] = useState<InitializeResponse>()
  const [running, setRunning] = useState<AuthMethod>() // the sign-in that runs
  const [link, setLink] = useState<SignInLink>()
  const [form, setForm] = useState<SignInForm>()
  const [output, setOutput] = useState("") // a terminal sign-in's, as it prints it
  const [terminal, setTerminal] = useState<string>() // a terminal sign-in's id
  const [failure, setFailure] = useState<string>()
  const controller = useRef<AbortController>(undefined) // leaving it, or the page, stops it (the bridge then cancels)
  const accepted = useRef<string>(undefined) // the link's, once opened: ACP takes one answer
  useEffect(() => () => controller.current?.abort(), [])
  useEffect(() => {
    fetch(`${agent.baseUrl}/auth`, {})
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`GET auth failed: ${r.status}`))))
      .then(setInit, (e: Error) => setFailure(e.message))
  }, [agent, fetch])
  const post = (path: string, body: unknown, signal?: AbortSignal) =>
    fetch(`${agent.baseUrl}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal })
  const answer = (id: string, response: unknown) => post(`/auth/elicitations/${encodeURIComponent(id)}`, response)

  async function start(method: AuthMethod) {
    controller.current?.abort() // one at a time here
    const c = (controller.current = new AbortController())
    setFailure(undefined)
    setRunning(method)
    try {
      const response = await post(method.type === "terminal" ? "/auth/terminal" : "/auth", { methodId: method.id }, c.signal)
      if (!response.ok || !response.body) throw new Error(`POST auth failed: ${response.status}`)
      for await (const m of lines(response.body)) {
        const { id, params } = m
        if (m.method === "elicitation/create" && id && params) {
          if (params.mode === "url") setLink({ id, url: params.url ?? "", message: params.message })
          else if (params.mode === "form") setForm({ id, message: params.message, requestedSchema: params.requestedSchema })
        } else if (m.output !== undefined) {
          const output = m.output
          setOutput((t) => t + output)
        } else if (id !== undefined) setTerminal(id)
        else if (m.error) throw new Error(m.error.message)
        else if (m.result) return signedIn()
      }
    } catch (e) {
      if (!c.signal.aborted) setFailure(e instanceof Error ? e.message : String(e))
    } finally {
      // Unless another took its place (no return here: it would replace the try's own).
      if (controller.current === c) {
        controller.current = undefined
        setRunning(undefined)
        setLink(undefined)
        setForm(undefined)
        setOutput("")
        setTerminal(undefined)
      }
    }
  }

  return {
    name: init?.agentInfo?.title ?? init?.agentInfo?.name,
    methods: init && (init.authMethods ?? []), // undefined until read
    failure,
    running,
    link,
    form,
    output,
    // Whether the running sign-in takes what the user types (a terminal one).
    asks: terminal !== undefined,
    start,
    // Opening the agent's link accepts it (ACP: consent to open it).
    accept: () => {
      if (!link || accepted.current === link.id) return
      accepted.current = link.id
      void answer(link.id, { action: "accept" })
    },
    // The form's values (ACP accept's content), or the user's refusal.
    submit: (content: Record<string, unknown>) => {
      if (!form) return
      setForm(undefined)
      void answer(form.id, { action: "accept", content })
    },
    decline: () => {
      if (!form) return
      setForm(undefined)
      void answer(form.id, { action: "decline" })
    },
    send: (text: string) => {
      if (terminal) void post(`/auth/terminal/${encodeURIComponent(terminal)}/input`, { text })
    },
    cancel: () => controller.current?.abort(),
  }
}

export function SignIn() {
  const s = useSignIn()
  const [input, setInput] = useState("")
  const text = s.link ? `${s.link.message}\n${s.link.url}` : s.output
  const send = (e: React.FormEvent) => {
    e.preventDefault()
    s.send(input)
    setInput("")
  }

  return (
    <Alert className="mb-2">
      <KeyRoundIcon />
      <AlertTitle>Sign in to {s.name ?? "the agent"}</AlertTitle>
      <AlertDescription>
        {s.running ? (
          <>
            <pre className="font-mono text-xs break-all whitespace-pre-wrap">
              {text.split(/(https?:\/\/\S+)/).map((part, i) =>
                i % 2 ? (
                  <a key={i} className="underline" href={part} onClick={s.accept} rel="noopener noreferrer" target="_blank">
                    {part}
                  </a>
                ) : (
                  part
                ),
              )}
            </pre>
            {s.form && (
              <ElicitationForm key={s.form.id} message={s.form.message} onAnswer={s.submit} onDecline={s.decline} schema={s.form.requestedSchema} />
            )}
            <form className="mt-2 flex gap-2" onSubmit={send}>
              {s.asks && (
                <>
                  <input aria-label="Answer" className="min-w-0 flex-1 rounded border px-2 py-1" onChange={(e) => setInput(e.target.value)} value={input} />
                  <Button size="sm" type="submit" variant="outline">Send</Button>
                </>
              )}
              <Button onClick={s.cancel} size="sm" type="button" variant="ghost">Cancel</Button>
            </form>
          </>
        ) : (
          <>
            {s.failure && <p>{s.failure}</p>}
            {s.methods?.length === 0 && <p>The agent offers no way to sign in here.</p>}
            <div className="mt-2 flex flex-wrap gap-2">
              {s.methods?.map((m) => (
                <Button key={m.id} onClick={() => void s.start(m)} size="sm" title={m.description ?? undefined} variant="outline">
                  {m.name}
                </Button>
              ))}
            </div>
          </>
        )}
      </AlertDescription>
    </Alert>
  )
}

// The response's lines, each a JSON message.
async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<Line> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    const parts = (buffer + decoder.decode(value, { stream: true })).split("\n")
    buffer = parts.pop() ?? ""
    for (const line of parts) if (line) yield JSON.parse(line) as Line
  }
}
