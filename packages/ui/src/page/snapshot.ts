// The page as the agent reads it: Playwright's accessibility snapshot in its AI mode (vendored, see
// src/vendor/playwright/NOTICE), the same YAML with [ref=eN] that Playwright MCP's browser_snapshot
// returns. A ref names the element it was given to in the latest snapshot, while that element is
// still in the page: one removed from the DOM fails, as Playwright's aria-ref engine checks
// isConnected, and the agent must snapshot again. A ref of a node the snapshot's distillation left
// out of its YAML still resolves (the vendored distiller keeps the snapshot's refs).
// Left out, through Playwright's own global options (an edit the vendor script makes): elements in
// the chat's own UI or marked private (PRIVATE), which the walk skips and names ignore; and secret
// values (secret()), which no name takes and whose own field shows "(hidden)".
import { renderAriaSnapshotAsYaml } from "@harness-ui/ui/vendor/playwright/isomorphic/ariaSnapshotRenderer"
import type { AriaNode } from "@harness-ui/ui/vendor/playwright/isomorphic/ariaSnapshot"
import { type AriaSnapshot, ariaNodeElement, generateAriaTree, renderAriaTreeAsJSON } from "@harness-ui/ui/vendor/playwright/injected/ariaSnapshot"
import { closestCrossShadow, setGlobalOptions } from "@harness-ui/ui/vendor/playwright/injected/domUtils"

/** What the agent never reads or acts on: the chat's own UI, which marks itself, and any element a
 *  host marks `data-harness-ui-private` (sign-in, billing...). As session replay tools exclude an
 *  element by their own attribute (Sentry's data-sentry-block, FullStory's fs-exclude): no standard
 *  says "not for the agent", and aria-hidden or inert would hide it from people too. */
export const PRIVATE = "[data-harness-ui-private]"

/** Whether an element is in a private part of the page: marked, or inside a marked element, across
 *  shadow roots. The walk skips a marked subtree, but aria-owns and name references (aria-labelledby,
 *  <label for>) reach an element directly. */
export const isPrivate = (element: Element) => !!closestCrossShadow(element, PRIVATE)

/** A field whose value is a secret, by HTML's own markers: a password input, or an autocomplete
 *  token for credentials, one-time codes or payment cards (WHATWG HTML, "Autofill"). */
export function secret(element: Element) {
  // By its name: an element of a frame of the page's origin is no HTMLInputElement of this page's.
  if (element.localName === "input" && (element as HTMLInputElement).type === "password") return true
  const tokens = (element.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/)
  return tokens.some((t) => t === "current-password" || t === "new-password" || t === "one-time-code" || t.startsWith("cc-"))
}

setGlobalOptions({ excluded: isPrivate, secret })

let last: AriaSnapshot | undefined

/** The page's snapshot as YAML; its refs replace the last snapshot's. */
export function snapshot(root: Element = document.body): string {
  const tree = generateAriaTree(root, { mode: "ai" })
  mask(tree.root)
  last = tree
  return renderAriaSnapshotAsYaml(renderAriaTreeAsJSON(tree, { mode: "ai" }).json)
}

// A secret field's own value (a textbox's text, a select's options) is shown as "(hidden)" when it
// has one: the agent knows the field is there and filled, not what it holds.
function mask(node: AriaNode) {
  for (const child of node.children) {
    if (typeof child === "string") continue
    const element = ariaNodeElement(child)
    if (element && secret(element)) child.children = (element as HTMLInputElement).value ? ["(hidden)"] : []
    else mask(child)
  }
}

/** The latest snapshot's iframes, by ref (Playwright's iframeRefs), whose frames' snapshots go under them. */
export const iframes = () => (last?.iframeRefs ?? []).map((ref) => ({ ref, element: last!.info.get(ref)?.element }))

/** The element a ref names, or why the agent cannot act on it. */
export function resolve(ref: string): Element | string {
  const element = last?.info.get(ref)?.element
  if (!element?.isConnected) return `Ref ${ref} is not in the current page. Take a new browser_snapshot and use its refs.`
  if (isPrivate(element)) return `Ref ${ref} is in a part of the page the assistant does not use.`
  return element
}
