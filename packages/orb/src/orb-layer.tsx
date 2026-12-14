// Several orbs on one page, each its own chat (its own AgentProvider: another harness, another session), as the
// workbench draws several harnesses: docked orbs in the same corner stack along its edge instead of covering one
// another, as sonner's Toaster stacks toasts at a position, by the heights it measures. The first in a corner is at
// its edge; one dragged into a corner goes after those already there. Without an OrbLayer, an orb rests alone.
import {
  createContext,
  useContext,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react"
import type { Corner } from "./orb"

const GAP = 12

type Entry = { corner: Corner; height: number; order: number }

function createStack() {
  const entries = new Map<object, Entry>()
  const listeners = new Set<() => void>()
  let offsets = new Map<object, number>()
  let covered = new Set<object>() // with another orb after it in its corner, over the way it would open
  let next = 0
  const changed = () => {
    offsets = new Map()
    covered = new Set()
    const sorted = [...entries].sort(([, a], [, b]) => a.order - b.order)
    const at: Partial<Record<Corner, number>> = {}
    const last: Partial<Record<Corner, object>> = {}
    for (const [key, e] of sorted) {
      offsets.set(key, at[e.corner] ?? 0)
      at[e.corner] = (at[e.corner] ?? 0) + e.height + GAP
      const before = last[e.corner]
      if (before) covered.add(before)
      last[e.corner] = key
    }
    for (const l of listeners) l()
  }
  return {
    add(key: object, corner: Corner, height: number) {
      entries.set(key, { corner, height, order: next++ })
      changed()
    },
    resize(key: object, height: number) {
      const e = entries.get(key)
      if (!e || e.height === height) return
      e.height = height
      changed()
    },
    remove(key: object) {
      if (entries.delete(key)) changed()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    offset: (key: object) => offsets.get(key) ?? 0,
    covered: (key: object) => covered.has(key),
  }
}
type Stack = ReturnType<typeof createStack>

const OrbLayerContext = createContext<Stack | null>(null)

/** Around several orbs on one page: docked in the same corner, they stack along its edge. */
export function OrbLayer({ children }: { children: ReactNode }) {
  const [stack] = useState(createStack)
  return <OrbLayerContext.Provider value={stack}>{children}</OrbLayerContext.Provider>
}

const none = () => () => {}

/** How far from its corner's edge a docked orb rests, past the orbs before it there (0 alone, or outside an OrbLayer),
 *  and whether another orb rests after it, where what rises over it would open: then it opens to the side. */
export function useOrbStack(corner: Corner, orb: RefObject<HTMLElement | null>, docked: boolean) {
  const stack = useContext(OrbLayerContext)
  const [key] = useState(() => ({}))
  useLayoutEffect(() => {
    const el = orb.current
    if (!stack || !docked || !el) return
    stack.add(key, corner, el.offsetHeight)
    const sized = new ResizeObserver(() => stack.resize(key, el.offsetHeight))
    sized.observe(el)
    return () => {
      sized.disconnect()
      stack.remove(key)
    }
  }, [stack, key, corner, docked, orb])
  const offset = useSyncExternalStore(stack?.subscribe ?? none, () => (stack ? stack.offset(key) : 0))
  const covered = useSyncExternalStore(stack?.subscribe ?? none, () => (stack ? stack.covered(key) : false))
  return { offset, covered }
}
