import "@w3c/webmcp-polyfill/auto"
import { Toaster } from "@harness-ui/ui/components/sonner"
import { lazy, type ReactNode, Suspense, useEffect, useState } from "react"
import { type Toolkit, WebSpeechDictationAdapter, WebSpeechSynthesisAdapter } from "@assistant-ui/react"
import { AgentChat, AgentProvider, AssistantModal, AssistantSidebar, devGenerativeUI, devGenerativeUIInstructions } from "@harness-ui/ui"
import { HarnessByline, HarnessPicker, locationFor } from "./components/harness-picker"
import { voiceStore } from "@harness-ui/voice"

// Demo host app: the only configuration is the agent backend's URL.
// It keeps the open thread in the page URL (?thread=) so a reload reopens it, and shows each
// layout (?layout=page|sidebar|modal|orb|orbs).
const params = new URLSearchParams(location.search)
const url = params.get("url") ?? import.meta.env.VITE_AGENT_URL ?? "/agent"
const layout = params.get("layout") ?? "page"

const showThread = (threadId: string) => {
  if (threadId) params.set("thread", threadId)
  else params.delete("thread") // a new thread, not created yet
  history.replaceState(null, "", `?${params}`)
}
// Starter prompts that show generative UI: a spec of components, a form, a widget, a diagram.
const suggestions = [
  { title: "Compare", label: "three laptops", prompt: "Show me a comparison of three laptops (name, price, battery life, weight) I can scan quickly." },
  { title: "Form", label: "an address", prompt: "Show an address form with Street, City and ZIP fields and a Save button that sends me back what I entered." },
  { title: "Calculator", label: "tips", prompt: "Give me a tip calculator: bill amount, tip percent slider, and the computed tip and total that update as I change them." },
  { title: "Diagram", label: "a login flow", prompt: "Draw a flowchart of a login process with 4 steps." },
]
// The full page has room for artifacts beside the thread, and a starter prompt for one.
const pageSuggestions = [...suggestions, { title: "Artifact", label: "a landing page", prompt: "Build a landing page for a coffee shop with modern CSS, as an artifact." }]
// The app's own tool: the agent calls it, it runs here, in the browser.
const appTools: Toolkit = {
  browser_time: {
    description: "The user's local date, time and time zone, from their browser.",
    parameters: { type: "object", properties: {} },
    execute: async () => ({
      time: new Date().toString(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }),
  },
}
// Voice input and read-aloud with the browser's Web Speech API (dictation where the browser has it).
const dictation = WebSpeechDictationAdapter.isSupported() ? new WebSpeechDictationAdapter() : undefined
const speech = new WebSpeechSynthesisAdapter()
// MCP app views load in the sandbox proxy page the server serves at sandbox.<its host>, an origin of
// its own (MCP Apps); an IP address has no subdomains, so sandbox.localhost, this machine.
// VITE_SANDBOX_URL for another (the dev server gives the agent's).
const sandboxHost = /^[\d.]+$|^\[/.test(location.hostname) ? `localhost${location.port && `:${location.port}`}` : location.host
const mcpAppsSandboxUrl = import.meta.env.VITE_SANDBOX_URL ?? `${location.protocol}//sandbox.${sandboxHost}/sandbox.html`
// The voice chat in the composer, loaded when first shown: its start button beside the composer's actions, its orb
// beside the box during a call. Always offered, as ChatGPT's is; on a server without voice routes (the CLI) a call
// that can't start ends.
const Voice = lazy(() => import("./voice"))
const LazyVoiceOrb = lazy(() => import("./voice").then((m) => ({ default: m.VoiceOrb })))
const PageVoice = lazy(() => import("./voice").then((m) => ({ default: m.PageVoice })))
function ComposerVoice({ children }: { children?: ReactNode }) {
  return <Suspense fallback={children}><Voice>{children}</Voice></Suspense>
}
function ComposerAside() {
  return <Suspense><LazyVoiceOrb /></Suspense>
}
const OrbChat = lazy(() => import("./orb"))
const OrbsChat = lazy(() => import("./orb").then((m) => ({ default: m.OrbsChat })))
const composerVoice = { ComposerVoice, ComposerAside, AssistantByline: params.has("picker") ? HarnessByline : undefined }
const startThread = params.has("picker") ? () => location.assign(locationFor()) : undefined
// While a voice call is on, each run tells the agent so; what that means for the answer is the backend's to say (the
// agent's instructions: -system or -system-file).
const getRunContext = () => (voiceStore.getState().realtimeStatus === "connected" ? [{ description: "Voice call", value: "on" }] : [])
const options = { url, threadId: params.get("thread") ?? undefined, onThreadChange: showThread, toolkit: { ...devGenerativeUI, ...appTools }, instructions: devGenerativeUIInstructions, getRunContext, suggestions, dictation, speech, mcpApps: true, mcpAppsSandboxUrl }

export function App() {
  // Toasts (shadcn's Sonner), mounted once at the root as shadcn's docs mount it: the voice call reports its errors there.
  return (
    <>
      {params.has("picker") ? <HarnessPicker>{(backend) => <Main backend={backend} />}</HarnessPicker> : <Main />}
      {params.get("voice") === "agent" && (
        <Suspense>
          <PageVoice />
        </Suspense>
      )}
      <Toaster />
    </>
  )
}

function Main({ backend = url }: { backend?: string }) {
  // Two chats, each its own provider and its own new thread (the page's ?thread= is the one chat's of the other layouts).
  if (layout === "orbs")
    return (
      <>
        <HostPage />
        <Suspense>
          {/* Not the page's getRunContext: it says a call is on to every chat on the page, and a call is one chat's. */}
          <OrbsChat provider={{ ...options, url: backend, threadId: undefined, onThreadChange: undefined, getRunContext: undefined }} url2={params.get("url2") ?? undefined} />
        </Suspense>
      </>
    )
  if (layout === "page")
    return (
      <div className={params.has("picker") ? "h-full" : "h-dvh"}>
        <AgentChat onNewThread={startThread} {...options} url={backend} artifacts suggestions={pageSuggestions} components={composerVoice} />
      </div>
    )
  return (
    <AgentProvider {...options} url={backend}>
      {layout === "sidebar" ? (
        <div className={params.has("picker") ? "h-full" : "h-dvh"}>
          <AssistantSidebar components={composerVoice}>
            <HostPage />
          </AssistantSidebar>
        </div>
      ) : layout === "orb" ? (
        <>
          <HostPage />
          <Suspense>
            <OrbChat />
          </Suspense>
        </>
      ) : (
        <>
          <HostPage />
          <AssistantModal onNewThread={startThread} components={composerVoice} />
        </>
      )}
    </AgentProvider>
  )
}

// Stands in for the host app's own page: a small contacts app the agent can read and work (page
// tools), with a tool it registers through WebMCP, and fields it must never read (a password, a card).
function HostPage() {
  const [contacts, setContacts] = useState([{ name: "Ada Lovelace", email: "ada@example.com", country: "UK" }])
  const [form, setForm] = useState({ name: "", email: "", country: "US", newsletter: false })
  const [open, setOpen] = useState<string | null>(null)
  const add = (c: { name: string; email: string; country: string }) => setContacts((all) => [...all, c])
  useEffect(() => {
    const registration = new AbortController()
    void document.modelContext?.registerTool(
      {
        name: "add_contact",
        description: "Add a contact to the address book",
        inputSchema: { type: "object", properties: { name: { type: "string" }, email: { type: "string" }, country: { type: "string" } }, required: ["name", "email"] },
        annotations: { consequentialHint: true },
        execute: (c: { name: string; email: string; country?: string }) => {
          add({ name: c.name, email: c.email, country: c.country ?? "US" })
          return { added: c.name }
        },
      },
      { signal: registration.signal },
    ).catch(() => {}) // aborted on unmount
    return () => registration.abort()
  }, [])
  return (
    <main className="space-y-6 p-8">
      <h1 className="text-2xl font-semibold">Contacts</h1>
      <ul className="divide-y rounded border">
        {contacts.map((c) => (
          <li key={c.email}>
            <div className="cursor-pointer p-2 hover:bg-muted" onClick={() => setOpen(open === c.email ? null : c.email)}>
              {c.name}
            </div>
            {open === c.email && <p className="px-2 pb-2 text-sm text-muted-foreground">{c.email} · {c.country}</p>}
          </li>
        ))}
      </ul>
      <form
        className="grid max-w-sm gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          add(form)
          setForm({ name: "", email: "", country: "US", newsletter: false })
        }}
      >
        <h2 className="font-medium">New contact</h2>
        <label className="grid gap-1 text-sm">Name<input className="rounded border px-2 py-1" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
        <label className="grid gap-1 text-sm">Email<input className="rounded border px-2 py-1" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></label>
        <label className="grid gap-1 text-sm">Country
          <select className="rounded border px-2 py-1" value={form.country} onChange={(e) => setForm({ ...form, country: e.target.value })}>
            <option value="US">United States</option><option value="UK">United Kingdom</option><option value="DE">Germany</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.newsletter} onChange={(e) => setForm({ ...form, newsletter: e.target.checked })} />Newsletter</label>
        <button className="rounded bg-primary px-3 py-1 text-primary-foreground" type="submit">Save contact</button>
      </form>
      <section className="grid max-w-sm gap-2">
        <h2 className="font-medium">Account</h2>
        <label className="grid gap-1 text-sm">Password<input className="rounded border px-2 py-1" type="password" defaultValue="hunter2" /></label>
        <label className="grid gap-1 text-sm">Card number<input className="rounded border px-2 py-1" autoComplete="cc-number" defaultValue="4242424242424242" /></label>
      </section>
    </main>
  )
}
