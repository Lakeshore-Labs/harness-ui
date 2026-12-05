import { createContext, useContext, useEffect, useState, type ReactNode } from "react"

type Harness = { id: string; name: string; command?: string; logo: string; available: boolean; url: string }

export function locationFor(id?: string) {
  const next = new URL(location.href)
  next.searchParams.delete("thread")
  if (id) next.searchParams.set("harness", id)
  else next.searchParams.delete("harness")
  return next.href
}

const CurrentHarness = createContext<Harness | undefined>(undefined)

export function HarnessByline() {
  const harness = useContext(CurrentHarness)
  return harness && <div className="mb-2 flex items-center gap-2 px-2 text-xs font-semibold">
    <img src={harness.logo} alt="" width={20} height={20} />{harness.name}
  </div>
}

export function HarnessPicker({ children }: { children: (url: string) => ReactNode }) {
  const params = new URLSearchParams(location.search)
  const id = params.get("harness")
  const layout = params.get("layout") ?? "page"
  const [choices, setChoices] = useState<Harness[]>([])
  const [error, setError] = useState("")
  const [selected, setSelected] = useState<Harness>()

  useEffect(() => {
    const controller = new AbortController()
    const request = async () => {
      const response = await fetch("/agent/harnesses", { signal: controller.signal })
      if (!response.ok) throw new Error("Could not discover the local harnesses.")
      const list: Harness[] = await response.json()
      setChoices(list)
      if (!id) return
      const choice = list.find((item) => item.id === id)
      if (!choice?.available) throw new Error("This harness is unavailable.")
      const check = await fetch(choice.url + "/capabilities", { signal: controller.signal })
      if (!check.ok) throw new Error((await check.text()).trim() || "Could not connect to this harness.")
      setSelected(choice)
    }
    void request().catch((err: Error) => { if (!controller.signal.aborted) setError(err.message) })
    return () => controller.abort()
  }, [id])

  return <div className="flex h-dvh flex-col">
    <header className="flex items-center gap-2 border-b px-4 py-2">
      <img src="/assets/logos/harness-ui.png" alt="" width={30} height={30} />
      <strong className="tracking-tight">Harness-UI</strong>
      {selected && <select className="ml-auto rounded border bg-background px-2 py-1 text-sm" aria-label="Chat layout"
        defaultValue={layout}
        onChange={(event) => {
          const next = new URL(location.href)
          next.searchParams.set("layout", event.target.value)
          location.assign(next.href)
        }}>
        <option value="page">Full page</option>
        <option value="sidebar">Sidebar</option>
        <option value="modal">Modal</option>
      </select>}
      {selected && <a className={layout === "sidebar" ? "text-sm" : "text-sm md:hidden"} href={locationFor()}>New thread</a>}
    </header>
    {selected ? <CurrentHarness.Provider value={selected}>
      <div className="min-h-0 flex-1">{children(selected.url)}</div>
    </CurrentHarness.Provider> : <main className="mx-auto w-full max-w-lg space-y-5 p-6 pt-16">
    <h1 className="text-2xl font-semibold">{id && !error ? "Opening chat…" : "New thread"}</h1>
    {error && <div role="alert" className="space-y-2"><p>{error}</p><a className="underline" href={locationFor()}>Refresh harnesses</a></div>}
    {!id && !choices.length && !error && <p role="status">Checking installed commands…</p>}
    <fieldset className="space-y-3"><legend className="text-sm font-medium">Select a harness</legend><ul className="space-y-2">{choices.map((item) => {
      const content = <><img src={item.logo} alt="" width={32} height={32} /><span><strong>{item.name}</strong>
        <small className="block text-muted-foreground">{item.command ?? "Built in"}{!item.available && " · Command unavailable"}</small></span></>
      const row = "flex items-center gap-3 rounded-lg border px-4 py-3"
      return <li key={item.id}>{item.available ? <a className={row + " hover:bg-muted"} href={locationFor(item.id)}>{content}</a> :
        <div className={row + " opacity-60"}>{content}</div>}</li>
    })}</ul></fieldset>
  </main>}
  </div>
}
