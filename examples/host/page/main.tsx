// The example host's desktop: each storage is an app, the person's ~/Desktop is its icons, and harness-ui's chat is
// in its right sidebar. None of the three libraries knows the others; this page joins them. The desktop registers its
// tools with WebMCP (document.modelContext), and harness-ui offers the page's tools to the agent, so the agent opens
// and arranges what is beside it.
import "@w3c/webmcp-polyfill/auto"
import { useMemo } from "react"
import { createRoot } from "react-dom/client"
import { Toaster } from "sonner"
import { Chat } from "./chat"
import {
  createDesktopStore,
  Desktop,
  type DesktopStore,
  type Listed,
} from "@lakeshore-labs/desktop-react"
import {
  connect,
  localStorageForUser,
} from "@lakeshore-labs/desktop-react/storage"
import { StorageProvider, useStorage } from "@lakeshore-labs/databox-react"
import { Terminal } from "@lakeshore-labs/computer-react"
import {
  Files,
  SCHEME,
  filesApp,
  storageEntries,
  useDesktopFolder,
  useFolderDrop,
} from "@lakeshore-labs/databox-desktop"
import "./index.css"

const chat: Listed = {
  id: "chat",
  name: "Chat",
  address: "desktop:chat",
  renderer: Chat,
}

// The person's computer at a prompt (the host's /computer/terminal). A command that ends may have written files, so
// every listing is read again, and a file written in ~/Desktop is an icon.
function TerminalApp() {
  const { dirs } = useStorage()
  return <Terminal url="/computer/terminal" onCommandEnd={() => dirs.invalidateAll()} />
}
const terminal: Listed = {
  id: "terminal",
  name: "Terminal",
  address: "desktop:terminal",
  renderer: TerminalApp,
}

// desktop is the folder of the person's namespace whose entries are the desktop's icons: their computer's ~/Desktop.
function Page({
  store,
  desktop,
  name,
}: {
  store: DesktopStore
  desktop: string
  name: string
}) {
  const { mounts } = useStorage()
  const listed = useMemo(() => [filesApp, ...storageEntries(mounts), terminal, chat], [mounts])
  useDesktopFolder(store, desktop)
  return (
    <div className="h-full" {...useFolderDrop(desktop)}>
      <Desktop
        store={store}
        listed={listed}
        renderers={{ [SCHEME]: Files }}
        name="Desktop"
        // Which app is in a sidebar is the host's to say; the user resizes and closes it.
        sidebars={{ right: { address: chat.address } }}
        // Who is at the desktop, and the host's chooser to be someone else.
        status={
          <a href="/choose?then=/desktop/" title="Choose who you are">
            {name} · Choose another person
          </a>
        }
      />
    </div>
  )
}

// Who the person is, and their desktop's folder; no one is asked who they are: the host shows its chooser at this
// page's address.
fetch("/me").then(async (r) => {
  if (r.status === 401) return location.reload()
  if (!r.ok) throw new Error(`/me: ${r.status}`)
  const me: { name: string; desktop: string } = await r.json()
  // The desktop's document is kept in this browser, one for each person.
  const kept = localStorageForUser(me.name)
  const store = createDesktopStore(kept.load())
  connect(store, kept)
  createRoot(document.getElementById("root")!).render(
    <StorageProvider baseUrl="/storage">
      <Page store={store} desktop={me.desktop} name={me.name} />
      <Toaster position="bottom-left" />
    </StorageProvider>
  )
})
