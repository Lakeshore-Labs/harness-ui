// Artifacts, as assistant-ui documents them (docs/tools/interactables, "Artifacts"; its
// with-artifacts example): asked for something to keep (a document, a piece of code, a web page,
// an image, a diagram), the agent calls `artifact`. The thread shows a card for it; opening the
// card shows the artifact beside the thread, with its preview, its source (editable) and its
// versions as the agent revises it (`update_artifact`, which assistant-ui adds once an artifact is
// in the thread). The tool runs in the browser, so it reaches the agent as an app tool.
// Opt in from the host: <AgentChat artifacts />, or in a layout of your own
//   <Artifacts>
//     <AgentProvider toolkit={artifacts} instructions={artifactInstructions} interactables>...<ArtifactPanel /></AgentProvider>
//   </Artifacts>
// A document's styles are generative UI's: import "@harness-ui/ui/generative-ui.css".
import {
  defineToolkit,
  unstable_interactableTool,
  unstable_useInteractable,
  unstable_useInteractableState,
  unstable_useInteractableVersions,
  type Unstable_InteractableToolRenderProps,
  useAuiState,
} from "@assistant-ui/react"
import { ArrowLeftIcon, Code2Icon, CopyIcon, EyeIcon, HistoryIcon, RefreshCcwIcon, Trash2Icon } from "lucide-react"
import { createContext, lazy, type ReactNode, Suspense, useContext, useEffect, useId, useMemo, useState } from "react"
import { MarkdownCodeBlock } from "@harness-ui/ui/components/assistant-ui/elements/markdown-text"
import { z } from "zod"
import { ArtifactCard } from "@harness-ui/ui/components/assistant-ui/elements/artifact-card"
import { GenerativeMarkdown } from "@harness-ui/ui/components/assistant-ui/elements/generative-markdown"
import { Artifact, ArtifactAction, ArtifactActions, ArtifactClose, ArtifactContent, ArtifactDescription, ArtifactHeader, ArtifactTitle } from "@harness-ui/ui/components/artifact"
import { WebPreview, WebPreviewBody, type WebPreviewBodyProps, WebPreviewConsole, type WebPreviewLog, WebPreviewNavigation, WebPreviewNavigationButton } from "@harness-ui/ui/components/web-preview"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@harness-ui/ui/components/dropdown-menu"
import { Input } from "@harness-ui/ui/components/input"
import { Textarea } from "@harness-ui/ui/components/textarea"
import { cn } from "@harness-ui/ui/lib/utils"

const artifactSchema = z.object({
  title: z.string().describe("A short title for the artifact."),
  type: z
    .enum(["document", "code", "html", "svg", "diagram"])
    .describe(
      "document: Markdown text. code: source code in `language`. html: a complete HTML document with inline CSS and JavaScript. svg: one SVG image. diagram: Mermaid source."
    ),
  language: z.string().optional().describe("For code: its language, such as python or typescript."),
  content: z.string().describe("The artifact itself, in the form its type says."),
})
/** An artifact's state, as `unstable_useInteractableState<ArtifactState>(id)` reads it. */
export type ArtifactState = z.infer<typeof artifactSchema>
const emptyArtifact: ArtifactState = { title: "Untitled artifact", type: "document", content: "" }
const artifactDescription =
  "Create an artifact when the user asks for something to keep, reuse or look at on its own: a document, a piece of code, a web page or interface, an image, a diagram. Give it a short title, its type and its whole content."

// The diagram renderer is large: it loads when an artifact first needs one. Code is the thread's own Code Block.
const MermaidDiagram = lazy(() =>
  import("@harness-ui/ui/components/assistant-ui/elements/mermaid-diagram").then((m) => ({ default: m.MermaidDiagram }))
)

// The page's console, as shadcn.io's Web Preview Console demo has its page send it (web-preview demos/console.tsx:21-38):
// each console.log, warn and error, and an uncaught error ("Uncaught " and its message, as the demo words it, :30-33),
// posted to the parent. The page's own console runs first; a value that can't be put in words is shown as one that
// couldn't.
const CONSOLE_SOURCE = "harness-ui-artifact"
const consoleBridge = `<script>(() => {
const send = (level, message) => parent.postMessage({ source: "${CONSOLE_SOURCE}", level, message }, "*");
const words = (value) => { try { return String(value) } catch { return Object.prototype.toString.call(value) } };
for (const level of ["log", "warn", "error"]) { const own = console[level]; console[level] = (...args) => { own.apply(console, args); send(level, args.map(words).join(" ")) } }
addEventListener("error", (event) => send("error", "Uncaught " + String(event.message).replace(/^Uncaught /, "")));
})()</script>`
// Where the bridge goes in a page: inside its <head>, else after its doctype, else first, so a page with a doctype
// keeps its standards mode (a script before the doctype puts it in quirks mode).
const withBridge = (html: string) => {
  const at = html.match(/<head[^>]*>/i) ?? html.match(/<!doctype[^>]*>/i)
  return at?.index === undefined ? consoleBridge + html : html.slice(0, at.index + at[0].length) + consoleBridge + html.slice(at.index + at[0].length)
}
const LEVELS = new Set(["log", "warn", "error"])

// A web page artifact in shadcn.io's Web Preview: the page in its sandbox (scripts and forms, no access to this page),
// and, as the children compose them, the toolbar (reload, the title, clear) and its console; only this preview's frame
// writes to the console, as the Console demo checks (console.tsx:44-63). Composed from children, as AI Elements' parts
// are (WebPreview > WebPreviewNavigation, WebPreviewBody, WebPreviewConsole); without any, the page alone.
type PreviewValue = { frameId: string; content: string; title: string; logs: WebPreviewLog[]; clear: () => void }
const PreviewContext = createContext<PreviewValue | null>(null)
function usePreview() {
  const value = useContext(PreviewContext)
  if (!value) throw new Error("ArtifactPreview parts must be used inside ArtifactView")
  return value
}

function HtmlPreview({ content, title, children }: { content: string; title: string; children?: ReactNode }) {
  const frameId = useId()
  const [logs, setLogs] = useState<WebPreviewLog[]>([])
  // New content (an update, a version restored) is a new page: its console starts empty.
  const [shown, setShown] = useState(content)
  if (shown !== content) {
    setShown(content)
    setLogs([])
  }
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const frame = document.getElementById(frameId) as HTMLIFrameElement | null
      const { source, level, message } = (event.data ?? {}) as { source?: unknown; level?: unknown; message?: unknown }
      // Only this preview's frame, and only a line as the bridge sends one: the page may post anything.
      if (event.source !== frame?.contentWindow || source !== CONSOLE_SOURCE || typeof level !== "string" || !LEVELS.has(level) || typeof message !== "string")
        return
      setLogs((current) => [...current, { level: level as WebPreviewLog["level"], message, timestamp: new Date() }])
    }
    window.addEventListener("message", receive)
    return () => window.removeEventListener("message", receive)
  }, [frameId])
  return (
    <PreviewContext.Provider value={{ frameId, content, title, logs, clear: () => setLogs([]) }}>
      <WebPreview className="min-h-0 flex-1 rounded-none border-0">{children ?? <ArtifactPreviewBody />}</WebPreview>
    </PreviewContext.Provider>
  )
}

/** A web page artifact's toolbar, a child of ArtifactView: reload, the title, and clear the console. */
export function ArtifactPreviewNavigation() {
  const { title, logs, clear } = usePreview()
  return (
    <WebPreviewNavigation>
      <WebPreviewNavigationButton action="reload" onClick={clear} tooltip="Reload">
        <RefreshCcwIcon aria-hidden="true" />
      </WebPreviewNavigationButton>
      <p className="min-w-0 flex-1 truncate px-1 text-sm text-muted-foreground">{title}</p>
      <WebPreviewNavigationButton disabled={logs.length === 0} onClick={clear} tooltip="Clear console">
        <Trash2Icon aria-hidden="true" />
      </WebPreviewNavigationButton>
    </WebPreviewNavigation>
  )
}

/** A web page artifact's page, in its sandbox, a child of ArtifactView (the one it shows without children). Iframe
 *  props (`sandbox`, `allow`, `referrerPolicy`) replace the defaults, as WebPreviewBody's do. */
export function ArtifactPreviewBody(props: Pick<WebPreviewBodyProps, "sandbox" | "allow" | "referrerPolicy">) {
  const { frameId, content, title } = usePreview()
  return <WebPreviewBody className="bg-white" id={frameId} sandbox="allow-scripts allow-forms" srcDoc={withBridge(content)} title={`Preview of ${title || "artifact"}`} {...props} />
}

/** A web page artifact's console, a child of ArtifactView. */
export function ArtifactPreviewConsole() {
  return <WebPreviewConsole logs={usePreview().logs} />
}

// An artifact as it is meant to be seen. The model's HTML runs in a sandbox without
// allow-same-origin (no access to the page); an SVG's frame runs no scripts at all.
function ArtifactPreview({ state: { title, type, language, content }, children }: { state: ArtifactState; children?: ReactNode }) {
  if (type === "html") return <HtmlPreview content={content} title={title}>{children}</HtmlPreview>
  if (type === "svg")
    return <iframe title={`Preview of ${title || "artifact"}`} srcDoc={content} sandbox="" className="min-h-0 flex-1 bg-white" />
  return (
    <div className="min-h-0 flex-1 overflow-auto p-4">
      {type === "document" ? (
        <GenerativeMarkdown value={content} />
      ) : (
        <Suspense>
          {type === "diagram" ? <MermaidDiagram code={content} /> : <MarkdownCodeBlock code={content} language={language ?? "text"} />}
        </Suspense>
      )}
    </div>
  )
}

/** What ArtifactView shows: the artifact as it is meant to be seen, or its source to edit. */
export type ArtifactViewMode = "preview" | "source"

// The artifact's preview or its source (its title and content, editable).
function ArtifactBody({ id, view, children }: { id: string; view: ArtifactViewMode; children?: ReactNode }) {
  const [state, { setState }] = unstable_useInteractable("artifact", {
    id,
    description: artifactDescription,
    stateSchema: artifactSchema,
    initialState: emptyArtifact,
  })
  if (view === "preview") return <ArtifactPreview state={state}>{children}</ArtifactPreview>
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Input
        aria-label="Artifact title"
        value={state.title}
        onChange={(event) => setState((previous) => ({ ...previous, title: event.target.value }))}
        className="h-11 shrink-0 rounded-none border-0 border-b font-semibold"
      />
      <Textarea
        aria-label="Artifact source"
        value={state.content}
        onChange={(event) => setState((previous) => ({ ...previous, content: event.target.value }))}
        spellCheck={false}
        className="min-h-0 flex-1 resize-none rounded-none border-0 font-mono text-xs"
      />
    </div>
  )
}

/** The instructions artifacts need, from the system prompt of assistant-ui's with-artifacts example:
 *  `update_artifact` exists only once an artifact does, so the model is told to change one with it. */
export const artifactInstructions =
  "When an artifact already exists and the user requests a change, call update_artifact with its id and only the fields that changed. Do not put an artifact's content in a code block."
/** The artifact tool, for AgentProvider's `toolkit`; it needs the provider's `interactables`. */
export const artifacts = defineToolkit({
  artifact: unstable_interactableTool({
    description: artifactDescription,
    stateSchema: artifactSchema,
    render: (props) => <ArtifactTrigger {...props} />,
  }),
})

type Target = { id: string; messageId: string }
type ArtifactsValue = { active: Target | null; open: (target: Target) => void; close: () => void; returnToOrigin: () => void }
const ArtifactsContext = createContext<ArtifactsValue | null>(null)

/** Which artifact is open: around both the thread (its cards) and ArtifactPanel. With `onOpen`, a
 *  card's click goes to the host instead (assistant-ui's docs: `openArtifact(id)` "is your own state
 *  setter"), which shows it where it likes with `<ArtifactPanel id>`. */
export function Artifacts({ children, onOpen }: { children: ReactNode; onOpen?: (target: Target) => void }) {
  const [active, setActive] = useState<Target | null>(null)
  const value = useMemo<ArtifactsValue>(
    () => ({
      active,
      open: onOpen ?? setActive,
      close: () => setActive(null),
      // Back to the message that made the artifact.
      returnToOrigin: () => {
        const messageId = active?.messageId
        setActive(null)
        if (!messageId) return
        requestAnimationFrame(() => {
          const message = Array.from(document.querySelectorAll<HTMLElement>("[data-message-id]")).find(
            (element) => element.dataset.messageId === messageId
          )
          message?.scrollIntoView({ behavior: "smooth", block: "center" })
        })
      },
    }),
    [active, onOpen]
  )
  return <ArtifactsContext.Provider value={value}>{children}</ArtifactsContext.Provider>
}

function useArtifacts() {
  const value = useContext(ArtifactsContext)
  if (!value) throw new Error("useArtifacts must be used inside Artifacts")
  return value
}

// The card in the message: this message's version of the artifact; it opens the panel.
function ArtifactTrigger({ state, version, id, streaming }: Unstable_InteractableToolRenderProps<ArtifactState>) {
  const messageId = useAuiState((s) => s.message.id)
  const { active, open } = useArtifacts()
  const shown = version && !version.isLatest ? version.state : state
  const content = shown.content ?? "" // missing while the call streams
  const meta = [
    content ? `${shown.type} · ${content.split(/\r?\n/).length} lines` : "Preparing",
    version && !version.isLatest && "earlier version",
    active?.id === id && "open",
  ]
  return (
    <ArtifactCard
      className="my-3"
      title={shown.title || "Untitled artifact"}
      meta={meta.filter(Boolean).join(" · ")}
      generating={streaming}
      words={content.split(/\s+/).filter(Boolean).length}
      onClick={streaming ? undefined : () => open({ id, messageId })}
    />
  )
}

// Whether the open thread has the call that made the artifact. Registering before it does (a host's window restored
// before the thread loads) would keep emptyArtifact over the state assistant-ui rebuilds from the thread's calls (core
// Interactables register: an instance's state wins over it), so the parts that register wait for it, as assistant-ui's
// example opens its panel from a card.
const useCreated = (id: string) => unstable_useInteractableVersions(id, "artifact").some((v) => v.origin === "create")

/** The open artifact beside the thread (the whole screen on a narrow one), inside AgentProvider
 *  and Artifacts. With `id`, that artifact instead, in a place of the host's (assistant-ui's
 *  with-artifacts example draws its panel by the target's id); its close and return buttons call
 *  `onClose`, and without it there are none, as they'd act on the panel beside the thread. It shows nothing
 *  until the open thread has the artifact (a window restored before the thread loads). Assembled from the
 *  parts below, which a host with chrome of its own composes instead. */
export function ArtifactPanel({ id, onClose }: { id?: string; onClose?: () => void }) {
  const { active } = useArtifacts()
  const shown = id ?? active?.id
  const created = useCreated(shown ?? "")
  if (!shown || !created) return null
  return <ArtifactWorkbench key={shown} id={shown} onClose={onClose} buttons={!id || !!onClose} />
}

/** Just the artifact `id`, inside AgentProvider: its preview, or its source to edit (`view`), with no header and no
 *  card. A web page shows only the page; its toolbar and console are children to compose, as AI Elements' Web Preview
 *  parts are: `<ArtifactPreviewNavigation />`, `<ArtifactPreviewBody />`, `<ArtifactPreviewConsole />`. Nothing until
 *  the open thread has the artifact, as ArtifactPanel. */
export function ArtifactView({ id, view = "preview", className, children }: { id: string; view?: ArtifactViewMode; className?: string; children?: ReactNode }) {
  const created = useCreated(id)
  if (!created) return null
  return (
    <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", className)} data-slot="artifact-view">
      <ArtifactBody key={id} id={id} view={view}>
        {children}
      </ArtifactBody>
    </div>
  )
}

/** Switches ArtifactView between the preview and the source; the host keeps `view` and passes it to both. */
export function ArtifactViewToggle({ view, onViewChange }: { view: ArtifactViewMode; onViewChange: (view: ArtifactViewMode) => void }) {
  return (
    <ArtifactAction
      aria-pressed={view === "source"}
      icon={view === "preview" ? Code2Icon : EyeIcon}
      onClick={() => onViewChange(view === "preview" ? "source" : "preview")}
      tooltip={view === "preview" ? "Edit the source" : "Show the preview"}
    />
  )
}

/** The artifact's versions, in a menu: each restores it. */
export function ArtifactVersions({ id }: { id: string }) {
  const versions = unstable_useInteractableVersions<ArtifactState>(id, "artifact")
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<ArtifactAction icon={HistoryIcon} tooltip={`${versions.length} ${versions.length === 1 ? "version" : "versions"}`} />} />
      <DropdownMenuContent align="end" className="w-44">
        {versions.map((version, index) => (
          <DropdownMenuItem key={index} onClick={version.restore}>
            v{index + 1} · {version.origin === "user-edit" ? "you" : "assistant"}
            {index === versions.length - 1 && <span className="ml-auto text-xs text-muted-foreground">latest</span>}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Copies the artifact's content, as shadcn.io's Artifact Default demo does. */
export function ArtifactCopy({ id }: { id: string }) {
  const [state] = unstable_useInteractableState<ArtifactState>(id)
  return <ArtifactAction icon={CopyIcon} onClick={() => state && void navigator.clipboard?.writeText(state.content)} tooltip="Copy" />
}

function ArtifactWorkbench({ id, onClose, buttons }: { id: string; onClose?: () => void; buttons: boolean }) {
  const [state] = unstable_useInteractableState<ArtifactState>(id)
  const artifacts = useArtifacts()
  const close = onClose ?? artifacts.close
  const returnToOrigin = onClose ?? artifacts.returnToOrigin
  const [view, setView] = useState<ArtifactViewMode>("preview")
  const { title, content } = state ?? emptyArtifact

  // What it is, in the words of its card in the message (ArtifactTrigger): its type and how many lines.
  const about = `${(state ?? emptyArtifact).type} · ${content.split(/\r?\n/).length} lines`

  // shadcn.io's Artifact (ui/artifact, its Default and Close demos): the title and a line about it, icon actions with
  // tooltips (the view, the versions, copy as the Default demo's, back to the conversation, close), and the content below.
  return (
    <aside className="fixed inset-0 z-30 flex min-w-0 flex-1 flex-col bg-muted p-2 md:static md:z-0 md:border-l md:p-4">
      <Artifact className="min-h-0 flex-1">
        <ArtifactHeader>
          <div className="min-w-0">
            <ArtifactTitle>{title || "Untitled artifact"}</ArtifactTitle>
            <ArtifactDescription>{about}</ArtifactDescription>
          </div>
          <ArtifactActions>
            <ArtifactViewToggle view={view} onViewChange={setView} />
            <ArtifactVersions id={id} />
            <ArtifactCopy id={id} />
            {buttons && (
              <>
                <ArtifactAction icon={ArrowLeftIcon} onClick={returnToOrigin} tooltip="Return to the conversation" />
                <ArtifactClose onClick={close} />
              </>
            )}
          </ArtifactActions>
        </ArtifactHeader>
        <ArtifactContent className="flex min-h-0 flex-col p-0">
          <ArtifactBody id={id} view={view}>
            <ArtifactPreviewNavigation />
            <ArtifactPreviewBody />
            <ArtifactPreviewConsole />
          </ArtifactBody>
        </ArtifactContent>
      </Artifact>
    </aside>
  )
}
