// MCP Apps (a tool's own UI) where the user wants them: in the answer, in a pane beside the thread,
// or over the whole chat, and never reloaded on the way. assistant-ui's part-grouping guide asks
// for this: one host-owned container for the app's life, created under a stable host element and
// moved, never reparented. Each app renders, through a portal whose target never changes, into a
// box in a layer at the top of the thread's scroll area: placed over the answer's placeholder, it
// scrolls with the thread (and the sticky composer stays over it); fixed over the pane when open.
// Each view runs in the ext-apps SDK's AppBridge, one per part with no MCP client (basic-host's
// newAppBridge, goose's McpAppRenderer), in a frame of the host's sandbox proxy page (basic-host's,
// on another origin: mcpAppsSandboxUrl), loaded and given the view's HTML as basic-host does it
// (implementation.ts, loadSandboxProxy and initializeApp).
// The view's calls to its server go to the thread's route (the bodies assistant-ui's
// McpAppsRemoteHost sent), or, when the host gives an MCP client for the view's server
// (mcpAppsClient), through that client: the bridge is made with it (AppBridge's first argument)
// and the SDK forwards the view's requests to the server itself (AppBridge.connect). The SDK
// leaves MCP Apps' visibility rule to the host, so a tool whose _meta.ui.visibility leaves out
// "app" is refused here, as the route refuses it (forApps, server/mcpapps.go). The app is told its
// mode, size, theme, locale and time zone as the MCP Apps host context, and the tool it was called
// for (toolInfo: the tool as its server lists it). A beside-the-thread pane is "fullscreen", as
// claude.ai reports its own pane.
// What an app reports of its view (ui/update-model-context) is part of the app's context, which
// every run sends (AG-UI context; runContext), as pageContext is: each live app's latest report,
// which replaces its last (MCP Apps). It is dropped when the app's frame goes or the thread changes.
// A view's own tools (MCP Apps, "App-Provided Tools") are the agent's, app_<name>, while it is shown
// (useAppBridgeTools).
import { type Toolkit, type ToolCallMessagePart, useAui } from "@assistant-ui/react"
import type { Client } from "@modelcontextprotocol/client"
import {
  AppBridge,
  buildAllowAttribute,
  type McpUiHostContext,
  type McpUiResourceCsp,
  type McpUiResourcePermissions,
  type McpUiSandboxProxyReadyNotification,
  PostMessageTransport,
} from "@modelcontextprotocol/ext-apps/app-bridge"
import { Maximize2Icon, PanelRightIcon } from "lucide-react"
import { Artifact, ArtifactAction, ArtifactActions, ArtifactClose, ArtifactHeader, ArtifactTitle } from "@harness-ui/ui/components/artifact"
import { createContext, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { autoUpdate } from "@floating-ui/dom"
import { useAppBridgeTools } from "@harness-ui/ui/components/app-bridge-tools"
import { Button } from "@harness-ui/ui/components/button"
import { cn } from "@harness-ui/ui/lib/utils"

type Tool = { name: string; title?: string; [key: string]: unknown }
type Open = { id: string; title: string; full: boolean } | null
type Size = { width: number; height: number }
type Report = { description: string; value: string }
type Post = (method: string, params: unknown) => Promise<unknown> // to the thread's route
// The kind of pane an expanded app is drawn in, as its host says (useMcpAppPane): a pane beside or over the thread is
// "fullscreen", as claude.ai reports its own pane; a floating window over the page is MCP Apps' "pip".
type PaneMode = "fullscreen" | "pip"
type McpApps = {
  open: Open
  paneMode?: PaneMode // none: no pane is drawn (a sidebar or a modal of the thread alone), so inline only
  setPaneMode?: (mode: PaneMode | undefined) => void // said by the pane drawn (useMcpAppPane), undefined when it goes
  inlineHidden: boolean // the thread's inline views are hidden (a host's collapsed conversation): they take no focus
  setInlineHidden?: (hidden: boolean) => void
  setOpen?: (open: Open | ((open: Open) => Open)) => void // none: no pane (a view outside a thread), inline only
  pane: HTMLElement | null
  setPane: (pane: HTMLElement | null) => void
  paneSize: Size
  widths: Record<string, number>
  tools: Record<string, Tool[]>
  load: (serverId: string) => void
  setWidth: (id: string, width: number) => void
  report: (id: string, report: Report | undefined) => void
  post?: Post // none: no thread yet
  client: (serverId: string) => Promise<Client | undefined> // the host's for the server; none: the route
  sandbox: (view: { serverId: string; resourceUri: string }) => URL | Error | undefined // the view's frame's page
  sandboxGiven: boolean // whether the page gave mcpAppsSandboxUrl
  bridges: { add: (bridge: AppBridge) => void; remove: (bridge: AppBridge) => void }
}
const McpAppsContext = createContext<McpApps | null>(null)
const INLINE_MAX_HEIGHT = 5000 // containerDimensions.maxHeight inline, as Claude sends it; the frame itself is capped at 75vh (fit)
const NO_TOOLS: Record<string, Tool[]> = {}
const NO_BRIDGES = { add: () => {}, remove: () => {} }
// The thread's scroll area, the apps' layer's home; a host's own thread marks its scroll area so too (the orb's).
const VIEWPORT = '[data-slot="aui_thread-viewport"]'
const HOST_INFO = { name: "harnessui", version: "0" }
// What the views may ask (MCP Apps hostCapabilities), as assistant-ui's bridge advertised them for
// these handlers (bridge.ts) and goose's McpAppRenderer does.
const CAPABILITIES = { openLinks: {}, serverTools: {}, serverResources: {}, updateModelContext: { text: {} }, message: { text: {} } }

// The apps' layer in a thread's scroll area, created once and kept as long as it is: just before
// the composer's footer, so an app paints over the messages (which are positioned) and under the
// sticky composer, by document order alone; in a scroll area with no footer (a host's own thread,
// the orb's), after the messages, for the same reason. Its containing block is the scroll area. It is not
// React's; the scroll area's children are, and React leaves a node it did not make.
const layers = new WeakMap<HTMLElement, HTMLElement>()
function layerOf(viewport: HTMLElement | null | undefined) {
  if (!viewport) return null
  let layer = layers.get(viewport)
  if (!layer) {
    layer = document.createElement("div")
    layer.style.cssText = "position:absolute;top:0;left:0;width:0;height:0"
    const footer = viewport.querySelector(".aui-thread-viewport-footer")
    if (footer) footer.before(layer)
    else viewport.append(layer)
    layers.set(viewport, layer)
  }
  return layer
}

/** The state of the thread's MCP apps, which its slot, pane and views share; the views' own tools,
 *  for AgentProvider's toolkit (setTools); and what the apps report, for each run (runContext). */
/** Where MCP app views load (AgentProvider's mcpAppsSandboxUrl): the host's sandbox proxy page, or
 *  a function that picks one for each view. */
export type McpAppsSandboxUrl = URL | string | ((view: { threadId: string; serverId: string; resourceUri: string }) => URL | string)

/** A host's MCP client for a view's server (AgentProvider's mcpAppsClient), connected (its
 *  `connect` done): the view's resource, toolInfo and requests go through it, not the thread's
 *  route. Undefined: the route. Asked once per server in a thread; the host keeps and closes it. */
export type McpAppsClient = (server: { serverId: string; threadId: string }) => Client | Promise<Client> | undefined

export function useMcpApps(
  url: string | undefined,
  threadId: string | undefined,
  fetch: typeof globalThis.fetch,
  sandboxUrl: McpAppsSandboxUrl | undefined,
  setTools: (tools: Toolkit) => void,
  hostClient?: McpAppsClient
) {
  const [open, setOpen] = useState<Open>(null)
  // The pane shows a view of this thread's: another thread closes it (React's "adjusting state when a prop changes").
  const [openIn, setOpenIn] = useState(threadId)
  if (openIn !== threadId) {
    setOpenIn(threadId)
    setOpen(null)
  }
  const [pane, setPane] = useState<HTMLElement | null>(null)
  const [paneSize, setPaneSize] = useState<Size>({ width: 0, height: 0 })
  // The panes drawn (useMcpAppPane), latest last: the latest is the one an app expands into; with none, apps stay inline.
  // The kind of the thread's one pane, said by it while it is drawn (useMcpAppPane); none drawn, apps stay inline.
  const [paneMode, setPaneMode] = useState<PaneMode>()
  const [inlineHidden, setInlineHidden] = useState(false)
  const [toolsOf, setServerTools] = useState<{ url?: string; all: Record<string, Tool[]> }>({ all: {} })
  const [widths, setWidths] = useState<Record<string, number>>({})
  useEffect(() => {
    if (!pane) return
    const observer = new ResizeObserver(([entry]) => setPaneSize({ width: Math.round(entry!.contentRect.width), height: Math.round(entry!.contentRect.height) }))
    observer.observe(pane)
    return () => observer.disconnect()
  }, [pane])

  // The thread's route: { method, params } as assistant-ui's McpAppsRemoteHost POSTs it.
  const post = useMemo<Post | undefined>(
    () =>
      url
        ? async (method, params) => {
            const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method, params }) })
            if (!r.ok) throw new Error(`MCP App host request "${method}" failed with ${r.status}: ${(await r.text()).slice(0, 500)}`)
            return r.json()
          }
        : undefined,
    [url, fetch]
  )

  // The host's client for a server of this thread's, asked once (until it fails), read when a view needs it.
  const clientOf = useRef(hostClient)
  useLayoutEffect(() => void (clientOf.current = hostClient))
  const clients = useRef(new Map<string, Promise<Client | undefined>>())
  const client = useCallback(
    (serverId: string) => {
      const of = clientOf.current
      if (!of || !threadId) return Promise.resolve(undefined)
      const key = JSON.stringify([threadId, serverId])
      let c = clients.current.get(key)
      if (!c) {
        c = Promise.resolve().then(() => of({ serverId, threadId }))
        clients.current.set(key, c)
        c.catch(() => clients.current.delete(key))
      }
      return c
    },
    [threadId]
  )

  // toolInfo: each server's tools, asked of the host's client or the route once, when its first
  // app shows. The route is the thread's, and so are its servers: the tools are kept by route.
  const asked = useRef(new Set<string>())
  const tools = toolsOf.url === url ? toolsOf.all : NO_TOOLS
  const load = useCallback(
    (serverId: string) => {
      if (!url || !post || asked.current.has(`${url} ${serverId}`)) return
      asked.current.add(`${url} ${serverId}`)
      const done = (list: Tool[]) => setServerTools((t) => ({ url, all: { ...(t.url === url ? t.all : {}), [serverId]: list } }))
      client(serverId)
        .then((c) => (c ? (c.listTools() as Promise<{ tools?: Tool[] }>) : (post("tools/list", { serverId }) as Promise<{ tools?: Tool[] }>)))
        .then((r) => done(r.tools ?? []))
        .catch(() => done([])) // the app still draws, without toolInfo
    },
    [url, post, client]
  )
  const setWidth = useCallback((id: string, width: number) => setWidths((all) => (all[id] === width ? all : { ...all, [id]: width })), [])

  // Each live app's latest report, by its part's id, for every run of the thread.
  const reports = useRef(new Map<string, Report>())
  useEffect(() => reports.current.clear(), [url])
  const report = useCallback((id: string, r: Report | undefined) => void (r ? reports.current.set(id, r) : reports.current.delete(id)), [])
  const runContext = useCallback(() => [...reports.current.values()], [])

  // Every live view's bridge, whose views' tools are the agent's.
  const [live, setLive] = useState<AppBridge[]>([])
  const bridges = useMemo(() => ({ add: (b: AppBridge) => setLive((all) => [...all, b]), remove: (b: AppBridge) => setLive((all) => all.filter((x) => x !== b)) }), [])
  const viewTools = useAppBridgeTools(live)
  useEffect(() => setTools(viewTools), [setTools, viewTools])

  // Where a view's frame loads: the host's sandbox, as given, or what its function picks for the view
  // (the host's policy: one origin, or one per thread, server or app). A view reloads only when its
  // URL changes, not when the function does; a function that throws or gives no URL fails the view.
  const sandbox = useCallback(
    (view: { serverId: string; resourceUri: string }): URL | Error | undefined => {
      if (sandboxUrl === undefined || !threadId) return undefined
      try {
        return new URL(String(typeof sandboxUrl === "function" ? sandboxUrl({ threadId, ...view }) : sandboxUrl), window.location.href)
      } catch (e) {
        return e instanceof Error ? e : new Error(String(e))
      }
    },
    [threadId, sandboxUrl]
  )
  const value = useMemo<McpApps>(
    () => ({ open, setOpen, paneMode, setPaneMode, inlineHidden, setInlineHidden, pane, setPane, paneSize, widths, tools, load, setWidth, report, post, client, sandbox, sandboxGiven: sandboxUrl !== undefined, bridges }),
    [open, paneMode, inlineHidden, pane, paneSize, widths, tools, load, setWidth, report, post, client, sandbox, sandboxUrl, bridges]
  )
  return { value, runContext }
}

export function McpAppsProvider({ value, children }: { value: McpApps; children: ReactNode }) {
  return <McpAppsContext.Provider value={value}>{children}</McpAppsContext.Provider>
}

/** AgentThread's McpApp slot: the app's header and place in the answer; the app itself lives in
 *  its page-level container, pinned over that place or over the pane. Without AgentProvider's
 *  mcpApps, the tool call's own rendering (children). */
export function McpAppSlot({ part, children }: { part: ToolCallMessagePart; children?: ReactNode }) {
  const apps = useContext(McpAppsContext)
  if (!apps?.post) return children
  return <PlacedApp apps={apps} part={part}>{children}</PlacedApp>
}

// The view's height: as tall as it asks (sizechange), up to the pane, or inline up to VS Code's 75vh
// (chatMcpAppSubPart.ts:58,107); until it asks, basic-host's 400px (index.module.css). As wide as
// its place; in the pane, the pane's height (goose's [&_iframe]:!h-full, McpAppRenderer.tsx:1072).
// Inline, goose's border on the frame's container when the resource prefers one, by default
// (_meta.ui.prefersBorder ?? true; McpAppRenderer.tsx:665,1076).
const FIRST_HEIGHT = 400
function fit(frame: HTMLIFrameElement | null, { expanded, apps, height, border }: { expanded: boolean; apps: McpApps; height?: number; border?: boolean }) {
  if (!frame) return
  frame.style.height = `${expanded ? apps.paneSize.height : (height ?? FIRST_HEIGHT)}px`
  frame.style.maxHeight = expanded ? "" : "75vh"
  for (const c of ["rounded-lg", "border", "overflow-hidden"]) frame.parentElement?.classList.toggle(c, Boolean(border) && !expanded)
}

type Resource = { html: string; meta?: { csp?: McpUiResourceCsp; permissions?: McpUiResourcePermissions; prefersBorder?: boolean } | null }
type Meta = { _meta?: { ui?: unknown } & Record<string, unknown> }

// What the route answers for mcp-apps/read-resource (server/mcpapps.go), asked of the host's client:
// the HTML and _meta.ui of the resource's own content, else of its entry in resources/list.
async function readApp(client: Client, uri: string): Promise<Partial<Resource>> {
  const content = (await client.readResource({ uri })).contents.findLast((c) => c.uri === uri) as (Meta & { text?: unknown }) | undefined
  let meta = content?._meta?.ui
  if (meta === undefined) meta = ((await client.listResources().catch(() => undefined))?.resources.find((r) => r.uri === uri) as Meta | undefined)?._meta?.ui
  return { html: typeof content?.text === "string" ? content.text : "", meta: (meta ?? null) as Resource["meta"] }
}

// Whether a view may call the tool: MCP Apps' _meta.ui.visibility, which leaves out "app" for a
// tool only the model may call (absent means both); the route's forApps (server/mcpapps.go).
const forApps = (tool: Meta) => {
  const visibility = isRecord(tool._meta?.ui) ? tool._meta.ui.visibility : undefined
  return !Array.isArray(visibility) || visibility.includes("app")
}
type ToolResult = Parameters<AppBridge["sendToolResult"]>[0]
const PROXY_READY: McpUiSandboxProxyReadyNotification["method"] = "ui/notifications/sandbox-proxy-ready"
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

// The theme, as basic-host sends its own (getTheme, each change after as host-context-changed): this
// host's is the .dark class on the root (tokens.css). Locale and time zone as Claude sends them.
const onTheme = (changed: () => void) => {
  const observer = new MutationObserver(changed)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
  return () => observer.disconnect()
}
const theme = () => (document.documentElement.classList.contains("dark") ? "dark" : "light")
// The host's styles (styles.variables): the names VS Code sends (mcpToolCallUI.ts:316-400), each from
// this UI's own token for what VS Code maps it to. They're resolved here (getComputedStyle), because
// the frame is on another origin. --font-sans is Claude's system stack (ion-dist.asar @24424874),
// since this UI's own font isn't loaded in the frame. Ghosts are transparent, as VS Code's are.
// Names with no token here (sizes, weights, line heights, shadows) are left out.
const COLORS: Record<string, Record<string, string>> = {
  background: { primary: "background", secondary: "sidebar", tertiary: "muted", inverse: "foreground", ghost: "", info: "info", danger: "destructive", success: "success", warning: "warning", disabled: "muted" },
  text: { primary: "foreground", secondary: "muted-foreground", tertiary: "muted-foreground", inverse: "background", ghost: "muted-foreground", info: "info-foreground", danger: "destructive-foreground", success: "success-foreground", warning: "warning-foreground", disabled: "muted-foreground" },
  border: { primary: "border", secondary: "border", tertiary: "border", inverse: "foreground", ghost: "", info: "info", danger: "destructive", success: "success", warning: "warning", disabled: "muted-foreground" },
  ring: { primary: "ring", secondary: "ring", inverse: "ring", info: "info", danger: "destructive", success: "success", warning: "warning" },
}
const TOKENS: Record<string, string> = { "--font-mono": "font-mono", "--border-radius-md": "radius-md" } // the radii this UI's CSS emits
const FONT_SANS = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
function hostStyles() {
  const css = getComputedStyle(document.documentElement)
  const named = [...Object.entries(COLORS).flatMap(([kind, tokens]) => Object.entries(tokens).map(([name, token]) => [`--color-${kind}-${name}`, token])), ...Object.entries(TOKENS)]
  const variables = Object.fromEntries(named.map(([name, token]) => [name, token ? css.getPropertyValue(`--${token}`).replace(/\s+/g, " ").trim() : "transparent"]).filter(([, value]) => value))
  return { variables: { ...variables, "--font-sans": FONT_SANS } } as McpUiHostContext["styles"]
}
const READY_TIMEOUT = 30_000 // Claude's (readyTimeoutMs)
const GUARDED = new Set(["ui/message", "ui/open-link", "ui/request-display-mode"]) // Claude's, those this host handles

/** One part's view: its resource from the host's client or the route, then its AppBridge and
 *  frame together (goose's McpAppRenderer), in `box`, which outlives the view until teardown is
 *  answered. `onFail`: the resource or the frame failed, in words for the user. */
function AppView({ apps, part, tool, title, box, onFail, onModes }: { apps: McpApps; part: ToolCallMessagePart; tool?: Tool; title: string; box: HTMLElement; onFail: (message: string) => void; onModes?: (modes: string[] | undefined) => void }) {
  const aui = useAui()
  const id = part.toolCallId
  const serverId = part.mcp?.app?.serverId
  const uri = part.mcp?.app?.resourceUri
  const expanded = apps.open?.id === id
  const app = serverId ? `${serverId} · ${part.toolName}` : part.toolName
  const dark = useSyncExternalStore(onTheme, theme)
  const hostContext = useMemo<McpUiHostContext>(
    () => ({
      theme: dark,
      styles: hostStyles(),
      locale: navigator.language,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      displayMode: expanded && apps.paneMode ? apps.paneMode : "inline",
      availableDisplayModes: apps.setOpen && apps.paneMode ? ["inline", apps.paneMode] : ["inline"],
      containerDimensions: expanded ? apps.paneSize : { width: apps.widths[id] ?? 0, maxHeight: INLINE_MAX_HEIGHT },
      // MCP Apps: toolInfo.id is the tools/call request's JSON-RPC id, which the agent sent, not the page.
      ...(tool && { toolInfo: { tool: tool as never } }),
    }),
    [dark, expanded, apps.paneMode, apps.paneSize, apps.widths, apps.setOpen, id, tool]
  )
  // What the handlers read when the view asks: this render's (goose's refs).
  const now = useRef({ apps, expanded, title, app, hostContext, aui, onFail, onModes, height: undefined as number | undefined, border: false, settling: false })
  useLayoutEffect(() => void Object.assign(now.current, { apps, expanded, title, app, hostContext, aui, onFail, onModes }))

  // The resource, and the host's client it came through (null: the route's).
  const [resource, setResource] = useState<Resource & { client: Client | null }>()
  const { post, client } = apps
  useEffect(() => {
    if (!uri) return
    let current = true
    client(serverId ?? "")
      .then(async (c) => {
        if (c) return { ...(await readApp(c, uri)), client: c }
        if (!post) throw new Error(`no MCP client for ${serverId ?? "its server"}`)
        return { ...((await post("mcp-apps/read-resource", { uri, ...(serverId && { serverId }) })) as Partial<Resource>), client: null }
      })
      .then((res) => {
        if (typeof res?.html !== "string" || !res.html.trim()) throw new Error(`no HTML for ${uri}`)
        if (current) setResource({ html: res.html, meta: res.meta, client: res.client })
      })
      .catch((e: unknown) => current && now.current.onFail(`Error loading MCP App: ${e instanceof Error ? e.message : String(e)}`)) // VS Code's (chatMcpAppSubPart.ts:307)
    return () => void (current = false)
  }, [uri, serverId, post, client])

  const frame = useRef<HTMLIFrameElement>(null)
  useEffect(() => fit(frame.current, now.current), [expanded, apps.paneSize])
  // Back inline, its size reports are ignored for 300 ms: the view reflows from the pane's height to
  // its own, through a cascade of reports (goose's, McpAppRenderer.tsx:803-826).
  const wasExpanded = useRef(expanded)
  useEffect(() => {
    const was = wasExpanded.current
    wasExpanded.current = expanded
    const current = now.current
    if (expanded || !was) return
    current.settling = true
    const timer = window.setTimeout(() => (current.settling = false), 300)
    return () => {
      window.clearTimeout(timer)
      current.settling = false
    }
  }, [expanded])

  // The bridge and its frame, made, loaded and connected together (goose's McpAppRenderer), the frame
  // as basic-host loads it: the sandbox proxy page with the view's CSP in ?csp= (loadSandboxProxy);
  // once the proxy is ready, the bridge connects to the frame's window, as both target and source,
  // and gives it the view's HTML (initializeApp). On the way out, ui/resource-teardown to an
  // initialized view, waiting up to a second for its answer (Claude's), then the frame goes.
  const [bridge, setBridge] = useState<AppBridge | null>(null)
  const [initialized, setInitialized] = useState(false)
  const { bridges } = apps
  const resolved = uri ? apps.sandbox({ serverId: serverId ?? "", resourceUri: uri }) : undefined
  const sandboxHref = resolved instanceof URL ? resolved.href : undefined
  const sandboxError = resolved instanceof Error ? resolved.message : undefined
  useEffect(() => {
    if (!resource || !sandboxHref) return
    const sandbox = new URL(sandboxHref)
    const { html, meta, client } = resource
    const { csp, permissions, prefersBorder } = meta ?? {} // null from the route when the resource has no _meta.ui
    now.current.border = prefersBorder ?? true
    // With the host's client, the SDK's forwarding (set up by connect, below); without, the route.
    const b = new AppBridge(client, HOST_INFO, CAPABILITIES, { hostContext: now.current.hostContext })
    if (!client) {
      const route = (method: string) => (params: object | undefined) => now.current.apps.post!(method, { ...params, ...(serverId && { serverId }) }) as never
      b.oncalltool = route("tools/call")
      b.onreadresource = route("resources/read")
      b.onlistresources = route("resources/list")
    }
    // The SDK's tools/call forwarding, once connect has set it up, behind MCP Apps' visibility rule:
    // a tool the server lists without "app" (or doesn't list) is refused, as the route refuses it.
    const guard = (client: Client) => {
      const forward = b.oncalltool
      if (!forward) return // the server has no tools
      b.oncalltool = undefined // replaced, without the SDK's warning that it is
      b.oncalltool = async (params, extra) => {
        // The server's tools as already listed for the view's toolInfo; listed again only for a name not among them (a
        // tool the server added since). ponytail: a known tool whose visibility changes later is seen on reload.
        const known = now.current.apps.tools[serverId ?? ""]?.find((t) => t.name === params.name)
        const tool = known ?? (await client.listTools()).tools.find((t) => t.name === params.name)
        if (!tool || !forApps(tool as Meta)) throw new Error(`not a tool this app may call: ${params.name}`)
        return forward(params, extra)
      }
    }
    // The report is content's text blocks (the modality advertised): MCP Apps keeps
    // structuredContent for the UI, "not added to model context" (spec 2026-01-26, "Best
    // Practices"). Each replaces the app's last; one with no text leaves none.
    b.onupdatemodelcontext = async ({ content }) => {
      const value = (Array.isArray(content) ? content : []).flatMap((c) => (c?.type === "text" && typeof c.text === "string" ? [c.text] : [])).join("\n")
      if (live) now.current.apps.report(id, value ? { description: `What the MCP app ${now.current.app} reports it shows`, value } : undefined)
      return {}
    }
    // Only a mode the view declared in ui/initialize: the spec forbids granting it any other; and
    // only on a press handled within 250 ms (Claude's).
    b.onrequestdisplaymode = async ({ mode }, extra) => {
      const { expanded, title, apps } = now.current
      const { setOpen, paneMode } = apps
      const allowed = b.getAppCapabilities()?.availableDisplayModes
      if (!setOpen || !paneMode || !pressed(extra, 250) || (mode !== "inline" && mode !== paneMode) || (allowed && !allowed.includes(mode)))
        return { mode: expanded && paneMode ? paneMode : "inline" }
      if (mode === paneMode) setOpen({ id, title, full: false })
      else setOpen((o) => (o?.id === id ? null : o))
      return { mode }
    }
    // ui/message: its text into the composer, after what the user has typed, as assistant-ui's
    // McpAppRenderer does by default; only on a press (Claude's).
    b.onmessage = async ({ content }, extra) => {
      if (!pressed(extra)) return { isError: true }
      const text = content.flatMap((c) => (c.type === "text" && c.text ? [c.text] : [])).join("\n")
      if (!text) return { isError: true }
      try {
        const composer = now.current.aui.thread.composer()
        composer.setText([composer.getState().text, text].filter((t) => t.trim()).join(" "))
      } catch {
        return { isError: true } // a view outside a thread: no composer
      }
      return {}
    }
    // Only http and https, anything else an error (VS Code's, chatMcpAppModel.ts:1122-1139).
    b.onopenlink = async ({ url }, extra) => {
      if (!pressed(extra)) return { isError: true }
      const scheme = URL.parse(url)?.protocol
      if (scheme !== "http:" && scheme !== "https:") return { isError: true }
      window.open(url, "_blank", "noopener,noreferrer") // basic-host's
      return {}
    }
    b.addEventListener("sizechange", ({ height }) => {
      if (height !== undefined && height > 0 && !now.current.expanded && !now.current.settling) now.current.height = height // inline reports only (goose's, McpAppRenderer.tsx:823)
      fit(iframe, now.current)
    })
    let live = true
    let ready = false
    b.addEventListener("initialized", () => {
      if (!live) return
      ready = true
      setInitialized(true)
      // The modes the view declared (ui/initialize): Expand is offered only into one of them (MCP Apps, display modes).
      now.current.onModes?.(b.getAppCapabilities()?.availableDisplayModes)
    })

    const iframe = document.createElement("iframe")
    iframe.className = "block w-full border-0 bg-transparent" // fills its container, inline and in the pane (fit sets the height)
    iframe.title = now.current.title
    iframe.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms")
    // The sandbox checks who embeds it by the referrer, so the frame sends the page's origin, also on a
    // page whose Referrer-Policy is no-referrer (it would show no app).
    iframe.referrerPolicy = "origin"
    iframe.setAttribute("allow", [buildAllowAttribute(permissions), "focus-without-user-activation 'none'"].filter(Boolean).join("; ")) // Claude's
    // Part of Claude's user-activation gate (ion-dist.asar @75601300-@75604100): a capture-phase
    // listener stamps each guarded request from the frame with its event's userActivation.isActive,
    // by its id; the handler takes its request's stamp. Not copied: Claude's press gate, which also
    // refuses a press another request has used or other input on the page in the last 5 s
    // (@93253600). Here it would guard little: ui/message only fills the composer, which the user
    // still sends; window.open is already held to a press by the browser's popup blocker; a display
    // mode is the user's to undo. So one press lets a view send several within the activation.
    // A browser without MessageEvent.userActivation stamps nothing, so all three are refused.
    const stamps = new Map<unknown, { active: boolean; at: number }>()
    const stamp = (e: MessageEvent & { userActivation?: { isActive: boolean } | null }) => {
      if (e.source !== iframe.contentWindow || !isRecord(e.data) || !GUARDED.has(e.data.method as string)) return
      stamps.set(e.data.id, { active: e.userActivation?.isActive === true, at: performance.now() })
    }
    const pressed = ({ mcpReq }: { mcpReq: { id: unknown } }, within = Infinity) => {
      const s = stamps.get(mcpReq.id)
      stamps.delete(mcpReq.id)
      return s?.active === true && performance.now() - s.at < within
    }
    window.addEventListener("message", stamp, true)
    const settle = () => {
      window.removeEventListener("message", onReady)
      window.clearTimeout(timer)
    }
    // Claude's words for a frame that fails or times out (its sandbox setup, readyTimeoutMs).
    const fail = () => {
      settle()
      if (live) now.current.onFail(`Failed to set up MCP app${serverId ? ` for "${serverId}"` : ""}. Check that ${sandbox.host} is not blocked by your network or browser.`)
    }
    function onReady({ source, data }: MessageEvent) {
      if (source !== iframe.contentWindow || data?.method !== PROXY_READY) return
      settle()
      const view = iframe.contentWindow!
      b.connect(new PostMessageTransport(view, view))
        .then(() => {
          if (client) guard(client)
          return live ? b.sendSandboxResourceReady({ html, csp, permissions }) : undefined
        })
        .catch(fail)
    }
    const timer = window.setTimeout(fail, READY_TIMEOUT)
    window.addEventListener("message", onReady)
    const url = new URL(sandbox)
    if (csp) url.searchParams.set("csp", JSON.stringify(csp))
    iframe.src = url.href
    box.append(iframe)
    frame.current = iframe
    fit(iframe, now.current)
    bridges.add(b)
    setBridge(b)
    return () => {
      live = false
      settle()
      window.removeEventListener("message", stamp, true)
      bridges.remove(b)
      setBridge(null)
      setInitialized(false)
      if (frame.current === iframe) frame.current = null
      const gone = () => {
        void b.close()
        iframe.remove()
        if (!box.dataset.placed && !box.childElementCount) box.remove()
      }
      if (ready) b.teardownResource({}, { timeout: 1000 }).catch(() => {}).finally(gone)
      else gone() // the spec: nothing to a view before it is initialized
    }
  }, [id, serverId, bridges, box, resource, sandboxHref])
  // The host context as it changes, once the view has its first (goose).
  useEffect(() => {
    if (bridge && initialized) bridge.setHostContext(hostContext)
  }, [bridge, initialized, hostContext])

  // The tool's input as it streams (tool-input-partial), then once complete (tool-input), then its
  // result (a result that is not an object as text, as assistant-ui's bridge sends it), or that it
  // was cancelled: each once the view is initialized (basic-host's initializeApp, goose). The complete
  // input is sent for a call that took no arguments too, as {}: the spec has the host send it before the
  // result, and a view may wait for it. Only an empty partial is left out.
  const status = (part as { status?: { type: string } }).status?.type // the slot is given the part with its status
  const empty = part.argsText === "" || part.argsText === "{}"
  const args = useMemo(() => (empty ? {} : (part.args as Record<string, unknown>)), [empty, part.args])
  const result = useMemo<ToolResult | undefined>(
    () => (part.result === undefined ? undefined : isRecord(part.result) ? (part.result as ToolResult) : { content: [{ type: "text", text: String(part.result) }] }),
    [part.result]
  )
  // The complete input goes once per view (the spec: exactly once, before the result), whatever re-renders
  // the part with an equal input.
  const inputSent = useRef<AppBridge | null>(null)
  useEffect(() => {
    if (!bridge || !initialized || inputSent.current === bridge) return
    if (status === "running") {
      if (!empty) bridge.sendToolInputPartial({ arguments: args }).catch(() => {})
      return
    }
    inputSent.current = bridge
    bridge.sendToolInput({ arguments: args }).catch(() => {})
  }, [bridge, initialized, args, empty, status])
  useEffect(() => {
    if (bridge && initialized && result) bridge.sendToolResult(result).catch(() => {})
  }, [bridge, initialized, result])
  useEffect(() => {
    if (bridge && initialized && status === "incomplete" && !result) bridge.sendToolCancelled({}).catch(() => {})
  }, [bridge, initialized, status, result])

  if (!apps.sandboxGiven) return <p className="text-xs text-muted-foreground">This app can't show here: the page gives no sandbox for MCP apps (mcpAppsSandboxUrl).</p>
  if (sandboxError) return <p className="text-xs text-destructive">The page's sandbox URL for this app failed: {sandboxError}</p>
  return null
}

// A view's box in the apps layer: placed while its answer is; removed then, or by its view once
// teardown is answered.
function placeBox(box: HTMLElement, layer: HTMLElement) {
  box.dataset.placed = "1"
  layer.append(box)
  return () => {
    delete box.dataset.placed
    if (!box.childElementCount) box.remove()
  }
}
const setInert = (el: HTMLElement, inert: boolean) => void (el.inert = inert)
const setStyle = (box: HTMLElement, style: Partial<CSSStyleDeclaration>) => void Object.assign(box.style, style)

function PlacedApp({ apps, part, children }: { apps: McpApps; part: ToolCallMessagePart; children?: ReactNode }) {
  const id = part.toolCallId
  const serverId = part.mcp?.app?.serverId ?? ""
  const tool = apps.tools[serverId]?.find((t) => t.name === part.toolName)
  const title = tool?.title ?? part.toolName
  const expanded = apps.open?.id === id
  const place = useRef<HTMLDivElement>(null)
  // The view's box in the apps layer, made here and not by React, so that the view's frame can stay
  // in it until teardown is answered after this answer has gone (McpAppView removes it then).
  const [box] = useState(() => document.createElement("div"))
  const [layer, setLayer] = useState<HTMLElement | null>(null)
  // The view's failure, shown in the answer with a Retry that builds the view again (VS Code's
  // chatMcpAppSubPart.ts:298-323, its model's retry()): a new McpAppView, its resource and frame.
  const [failure, setFailure] = useState<string>()
  // The view's modes once it has initialized (null before; undefined: it listed none, so any).
  const [modes, setModes] = useState<string[] | undefined | null>(null)
  // Only once the view has said its modes (ui/initialize), and only into one of them, when it lists them.
  const canExpand = Boolean(apps.paneMode && modes !== null && (!modes || modes.includes(apps.paneMode)))
  // Put back from its pane, the focus returns to the Expand that opened it (a dialog's), if the pane took it along.
  const expand = useRef<HTMLButtonElement>(null)
  const wasExpanded = useRef(expanded)
  useEffect(() => {
    const was = wasExpanded.current
    wasExpanded.current = expanded
    if (was && !expanded && (!document.activeElement || document.activeElement === document.body)) expand.current?.focus()
  }, [expanded])
  const { pane, load, setWidth, report } = apps
  useEffect(() => load(serverId), [load, serverId])
  useEffect(() => () => report(id, undefined), [report, id])
  useLayoutEffect(() => (layer ? placeBox(box, layer) : undefined), [layer, box])
  useLayoutEffect(() => setLayer(layerOf(place.current?.closest<HTMLElement>(VIEWPORT))), [])
  // Into the pane, goose's enter animation, unless the user prefers reduced motion (useDisplayMode.ts:88-125,
  // main.css mcp-enter-fullscreen).
  useEffect(() => {
    if (expanded && !window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      box.animate([{ opacity: 0, transform: "scale(0.95)" }, { opacity: 1, transform: "none" }], { duration: 200, easing: "cubic-bezier(0.2, 0, 0, 1)" })
  }, [expanded, box])

  // Place the box: over the placeholder, in the scroll area's coordinates (so it scrolls with the
  // thread), or fixed over the pane; the placeholder takes the app's height in the same pass, so
  // nothing jumps a frame later. Again whenever the answer, the thread or the pane resizes.
  const ready = Boolean(layer && apps.tools[serverId])
  useLayoutEffect(() => {
    const viewport = layer?.closest<HTMLElement>(VIEWPORT)
    if (!viewport) return
    const pin = () => {
      if (place.current) place.current.style.height = expanded ? "0px" : `${box.offsetHeight}px`
      const target = expanded ? pane : place.current
      const r = target?.getBoundingClientRect()
      if (!r || r.width === 0) return void setStyle(box, { visibility: "hidden" })
      if (expanded) {
        // position: fixed is relative to the viewport unless an ancestor (backdrop-filter, transform, filter,
        // contain) is its containing block. A fixed probe at 0,0 beside the box (not the box, which the entry
        // animation transforms) shows where that origin is.
        const probe = box.parentElement?.appendChild(document.createElement("div"))
        if (probe) probe.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;visibility:hidden"
        const o = probe?.getBoundingClientRect() ?? { left: 0, top: 0 }
        probe?.remove()
        // Over a pane, on the page's background, as the pane's own is: a host's pane may let the page show through.
        setInert(box, false)
        return void setStyle(box, { visibility: "visible", position: "fixed", zIndex: "20", background: "var(--background)", left: `${r.left - o.left}px`, top: `${r.top - o.top}px`, width: `${r.width}px`, height: `${r.height}px` })
      }
      // Inline, hidden with the conversation (useMcpAppsHidden): it takes no focus.
      setInert(box, apps.inlineHidden)
      const v = viewport.getBoundingClientRect()
      setStyle(box, { visibility: "visible", position: "absolute", zIndex: "", background: "", left: `${r.left - v.left + viewport.scrollLeft}px`, top: `${r.top - v.top + viewport.scrollTop}px`, width: `${r.width}px`, height: "" })
    }
    pin()
    const sized = new ResizeObserver(() => {
      if (place.current) setWidth(id, Math.round(place.current.getBoundingClientRect().width))
      pin()
    })
    for (const el of [box, place.current, place.current?.closest(`${VIEWPORT} > *`), pane]) if (el) sized.observe(el)
    window.addEventListener("resize", pin)
    // Over a pane that moves (a host's window, dragged), pinned again as it moves: Floating UI's autoUpdate, which sees
    // a move by its layout shift as well as a resize or a scroll.
    // Not on a scroll: a pane doesn't move as a chat scrolls.
    const follow = expanded && pane ? autoUpdate(pane, box, pin, { ancestorScroll: false }) : undefined
    return () => {
      sized.disconnect()
      window.removeEventListener("resize", pin)
      follow?.()
    }
  }, [ready, layer, box, expanded, pane, id, setWidth, apps.inlineHidden])

  return (
    <div className="my-2">
      <div className="flex h-7 items-center gap-1 text-xs text-muted-foreground">
        <span className="min-w-0 truncate">
          {serverId ? `${serverId} · ${title}` : title}
        </span>
        <span className="flex-1" />
        {expanded ? (
          <>
            <span>Showing in another pane</span>
            <Button size="xs" variant="ghost" onClick={() => apps.setOpen?.(null)}>
              Show here
            </Button>
          </>
        ) : failure || !canExpand ? null : (
          <Button ref={expand} size="icon-xs" variant="ghost" aria-label="Expand view" onClick={() => apps.setOpen?.({ id, title, full: false })}>
            <Maximize2Icon />
          </Button>
        )}
      </div>
      <div ref={place} />
      {failure && (
        <div role="alert" className="flex flex-col items-start gap-2 text-xs">
          <p className="text-destructive">{failure}</p>
          <Button size="xs" variant="outline" onClick={() => setFailure(undefined)}>
            Retry
          </Button>
        </div>
      )}
      {/* The call's own row instead, once it has a result, with Claude's footnote (ion-dist.asar @93232133) */}
      {failure && part.result !== undefined && (
        <>
          {children}
          <span className="block text-xs text-muted-foreground">Couldn’t load this widget, so its result is shown as text.</span>
        </>
      )}
      {/* toolInfo first: an app may read it in ui/initialize */}
      {!failure &&
        layer &&
        apps.tools[serverId] &&
        createPortal(<AppView apps={apps} part={part} tool={tool} title={title} box={box} onFail={setFailure} onModes={setModes} />, box)}
    </div>
  )
}

/** The open app beside the thread, or over the thread and its panels ("Open fullscreen"); inside
 *  a `relative` parent, which fullscreen fills. */
export function McpAppPane() {
  const app = useMcpAppPane("fullscreen")
  // goose's: Esc leaves it, and its close button has the focus, so Esc reaches the page
  // (useDisplayMode.ts:191-199); goose's fullscreen is a modal overlay, this pane isn't, so only an
  // Esc within the pane (onKeyDown below), not one in the composer or a menu.
  const close = useRef<HTMLButtonElement>(null)
  const shown = Boolean(app)
  useEffect(() => void (shown && close.current?.focus()), [shown])
  if (!app) return null
  const { open, setOpen, setPane } = app
  return (
    <aside
      className={cn(
        "z-10 flex min-w-0 flex-col bg-background",
        open.full ? "absolute inset-0" : "max-md:fixed max-md:inset-0 md:w-[45%] md:shrink-0 md:border-l"
      )}
      onKeyDown={(e) => e.key === "Escape" && !e.defaultPrevented && setOpen(null)}
    >
      {/* Edited: shadcn.io's Artifact (ui/artifact, its Close demo): the view's title, an icon action with its tooltip,
          and Close, over the view, which fills the rest. */}
      <Artifact className="min-h-0 flex-1 rounded-none border-0">
        <ArtifactHeader>
          <ArtifactTitle className="min-w-0 flex-1 truncate">{open.title}</ArtifactTitle>
          <ArtifactActions>
            <ArtifactAction
              className="max-md:hidden"
              icon={open.full ? PanelRightIcon : Maximize2Icon}
              onClick={() => setOpen({ ...open, full: !open.full })}
              tooltip={open.full ? "Show chat" : "Open fullscreen"}
            />
            <ArtifactClose onClick={() => setOpen(null)} ref={close} />
          </ArtifactActions>
        </ArtifactHeader>
        <div ref={setPane} className="min-h-0 flex-1" />
      </Artifact>
    </aside>
  )
}

/** The open app, for a host's own frame round it in place of McpAppPane (the orb's window): which it is, how to
 *  change or close it, and where its view goes (setPane, the element the view is drawn over). Null while none is open
 *  or outside a thread. mode, from the host that draws the pane, is its kind: "fullscreen" beside or over the thread (McpAppPane's),
 *  "pip" a floating window over the page (MCP Apps' display modes). */
export function useMcpAppPane(mode?: PaneMode) {
  const apps = useContext(McpAppsContext)
  // The pane's kind, said by the host that draws it: what an expanded app is told it is in and may ask for.
  const setPaneMode = apps?.setPaneMode
  useEffect(() => {
    if (!mode || !setPaneMode) return
    setPaneMode(mode)
    return () => setPaneMode(undefined)
  }, [setPaneMode, mode])
  if (!apps?.open || !apps.setOpen) return null
  return { open: apps.open, setOpen: apps.setOpen, setPane: apps.setPane }
}

/** Says the thread's inline MCP app views are hidden (a host's collapsed conversation, the orb's folded one), so they
 *  take no focus; an expanded one, in its pane, stays usable. */
export function useMcpAppsHidden(hidden: boolean) {
  const setInlineHidden = useContext(McpAppsContext)?.setInlineHidden
  useEffect(() => {
    if (!setInlineHidden) return
    setInlineHidden(hidden)
    return () => setInlineHidden(false)
  }, [setInlineHidden, hidden])
}

/** An MCP App's view (`McpAppView`) outside a message: what a host passes. */
export type McpAppViewProps = {
  /** The tool call's view, as its `mcp-apps` activity gives it (`{ serverId, resourceUri, toolCallId, result }`). */
  app: { serverId: string; resourceUri: string; toolCallId: string; result?: unknown }
  /** The tool call's arguments (the view's tool input), when the host has them. */
  input?: Record<string, unknown>
  /** The tool's name, for the view's toolInfo (the tool as its server lists it). */
  toolName?: string
  /** The host's MCP client for the view's server, connected; the view's resource and requests go
   *  through it (AppBridge's forwarding), and a tool it hides from apps is refused. */
  client: Client | Promise<Client>
  /** The host's sandbox proxy page (as AgentProvider's mcpAppsSandboxUrl). */
  sandboxUrl: URL | string
  className?: string
}

/** An MCP App's view drawn where the host likes, outside a thread's messages: the same view as in
 *  an answer (its AppBridge and sandboxed frame, host context, guarded requests), inline only. It
 *  needs no AgentProvider: what the view reports (ui/update-model-context) and its own tools go to
 *  no agent, and ui/message, which fills a thread's composer, is refused outside one. */
export function McpAppView({ app, input, toolName, client, sandboxUrl, className }: McpAppViewProps) {
  const { serverId, resourceUri, toolCallId, result } = app
  const place = useRef<HTMLDivElement>(null)
  const [box] = useState(() => document.createElement("div"))
  useLayoutEffect(() => (place.current ? placeBox(box, place.current) : undefined), [box])
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry!.contentRect.width)))
    observer.observe(place.current!)
    return () => observer.disconnect()
  }, [])
  // toolInfo, from the host's client.
  const [tools, setTools] = useState<Tool[]>()
  useEffect(() => {
    let current = true
    Promise.resolve(client)
      .then((c) => c.listTools())
      .then((r) => current && setTools(r.tools as Tool[]), () => current && setTools([]))
    return () => void (current = false)
  }, [client])
  const [failure, setFailure] = useState<string>()
  const clientOf = useMemo(() => () => Promise.resolve(client), [client]) // stable: a new one reloads the view
  const apps = useMemo<McpApps>(
    () => ({
      open: null,
      inlineHidden: false,
      pane: null,
      setPane: () => {},
      paneSize: { width: 0, height: 0 },
      widths: { [toolCallId]: width },
      tools: tools ? { [serverId]: tools } : NO_TOOLS,
      load: () => {},
      setWidth: () => {},
      report: () => {},
      client: clientOf,
      sandbox: () => {
        try {
          return new URL(String(sandboxUrl), window.location.href)
        } catch (e) {
          return e instanceof Error ? e : new Error(String(e))
        }
      },
      sandboxGiven: true,
      bridges: NO_BRIDGES,
    }),
    [toolCallId, width, serverId, tools, clientOf, sandboxUrl]
  )
  // The call as a message's part, which the view reads: its input complete, its result if any.
  const part = useMemo(
    () => ({ type: "tool-call", toolCallId, toolName: toolName ?? "", args: input ?? {}, argsText: input ? JSON.stringify(input) : "", result, mcp: { app: { serverId, resourceUri } } }) as unknown as ToolCallMessagePart,
    [toolCallId, toolName, input, result, serverId, resourceUri]
  )
  const tool = tools?.find((t) => t.name === toolName)
  const title = tool?.title ?? toolName ?? resourceUri
  return (
    <div className={className}>
      <div ref={place} />
      {failure && (
        <div role="alert" className="flex flex-col items-start gap-2 text-xs">
          <p className="text-destructive">{failure}</p>
          <Button size="xs" variant="outline" onClick={() => setFailure(undefined)}>
            Retry
          </Button>
        </div>
      )}
      {!failure && tools && createPortal(<AppView apps={apps} part={part} tool={tool} title={title} box={box} onFail={setFailure} />, box)}
    </div>
  )
}
