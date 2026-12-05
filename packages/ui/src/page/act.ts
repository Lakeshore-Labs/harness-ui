// Acting on an element as a person would, from inside the page. Playwright drives real input from
// outside the page; a page can only dispatch events. So:
// - a click is the W3C UI Events and Pointer Events sequence (pointerdown, mousedown, focus,
//   pointerup, mouseup, click; enter events do not bubble), the click carrying the element's
//   activation behaviour (links, checkboxes, submit buttons); a double click is two clicks then
//   dblclick, as Playwright's dblclick; click is a PointerEvent, dblclick a MouseEvent;
// - fill and select follow Playwright's injected fill() and selectOptions(), with their errors;
//   text is set through the element's native value setter with input and change events, which
//   frameworks such as React listen for;
// - as Playwright's, an action first waits until the element is visible, and for click, fill and
//   select enabled (Playwright's getAriaDisabled), and for fill editable (its getReadonly); it does not wait for the
//   element to be stable or to receive the pointer;
// - keys are Playwright's (its US keyboard layout, vendored) and are pressed as its keyboard.press
//   presses them; a synthetic key runs the page's handlers but not the browser's own defaults,
//   except Enter in a form field, which does what HTML's implicit submission does (WHATWG HTML
//   4.10.21.2).
// Nothing here acts on the chat's own UI or on secret fields (page/snapshot.ts).
import { normalizeWhiteSpace } from "@harness-ui/ui/vendor/playwright/isomorphic/stringUtils"
import { isElementVisible } from "@harness-ui/ui/vendor/playwright/injected/domUtils"
import { getAriaDisabled, getReadonly } from "@harness-ui/ui/vendor/playwright/injected/roleUtils"
import { USKeyboardLayout } from "@harness-ui/ui/vendor/playwright/server/usKeyboardLayout"
import { isPrivate, secret } from "@harness-ui/ui/page/snapshot"

const NOT_BUBBLING = new Set(["pointerenter", "mouseenter"])
const POINTER = /^(pointer|click$)/

function fire(type: string, el: Element, init: MouseEventInit = {}) {
  const r = el.getBoundingClientRect()
  const at = { bubbles: !NOT_BUBBLING.has(type), cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, ...init }
  return el.dispatchEvent(POINTER.test(type) ? new PointerEvent(type, { pointerId: 1, pointerType: "mouse", isPrimary: true, ...at }) : new MouseEvent(type, at))
}

// Playwright MCP's default action timeout (timeouts.action in packages/playwright-core/src/tools/
// mcp/config.ts, v1.65.1; tab.actionTimeoutOptions gives it to each action).
const ACTION_TIMEOUT = 5000

const STATES = {
  visible: [isElementVisible, "Element is not visible"],
  enabled: [(el: Element) => !getAriaDisabled(el), "Element is not enabled"],
  editable: [(el: Element) => getReadonly(el) !== true, "Element is not editable"],
} as const

/** Waits, as Playwright's actionability checks do, until el is in each state, checked every
 *  animation frame (or 100 ms, as a hidden tab runs no frames) up to the action timeout; then the
 *  first it is not in. A removed element fails at once, as Playwright's "not attached". */
async function ready(el: Element, ...states: (keyof typeof STATES)[]): Promise<string | undefined> {
  const end = performance.now() + ACTION_TIMEOUT
  for (;;) {
    if (!el.isConnected) return "Element is not attached to the DOM"
    const failed = states.find((s) => !STATES[s][0](el))
    if (!failed) return
    if (performance.now() >= end) return STATES[failed][1]
    await new Promise((wake) => {
      requestAnimationFrame(wake)
      setTimeout(wake, 100)
    })
  }
}

export async function hover(el: Element): Promise<string | undefined> {
  const refused = await ready(el, "visible")
  if (!refused) move(el)
  return refused
}

function move(el: Element) {
  el.scrollIntoView({ block: "center", inline: "center" })
  for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) fire(type, el)
}

export async function click(el: Element, double = false): Promise<string | undefined> {
  const refused = await ready(el, "visible", "enabled")
  if (refused) return refused
  move(el)
  for (const detail of double ? [1, 2] : [1]) {
    fire("pointerdown", el, { buttons: 1, detail })
    if (fire("mousedown", el, { buttons: 1, detail }) && el instanceof HTMLElement) el.focus({ preventScroll: true })
    fire("pointerup", el, { detail })
    fire("mouseup", el, { detail })
    fire("click", el, { detail })
  }
  if (double) fire("dblclick", el, { detail: 2 })
}

const TYPE_INTO = new Set(["", "email", "number", "password", "search", "tel", "text", "url"])
const SET_VALUE = new Set(["color", "date", "time", "datetime-local", "month", "range", "week"])

function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value)
}

/** Fills an editable element, as Playwright's fill; a message when it cannot. */
export async function type(el: Element, text: string, submit = false): Promise<string | undefined> {
  if (secret(el)) return "This field holds a secret (a password, a one-time code or a card); the user fills it in."
  let value = text
  if (el instanceof HTMLInputElement) {
    const kind = el.type.toLowerCase()
    if (!TYPE_INTO.has(kind) && !SET_VALUE.has(kind)) return `Input of type "${kind}" cannot be filled`
    if (kind === "number" || SET_VALUE.has(kind)) value = text.trim()
    if (kind === "number" && isNaN(Number(value))) return "Cannot type text into input[type=number]"
  } else if (!(el instanceof HTMLTextAreaElement) && !(el instanceof HTMLElement && el.isContentEditable))
    return "Element is not an <input>, <textarea> or [contenteditable] element"
  const refused = await ready(el, "visible", "enabled", "editable")
  if (refused) return refused
  const field = el as HTMLElement
  field.focus()
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) setValue(el, value)
  else field.textContent = value
  el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: value }))
  if (!field.isContentEditable) el.dispatchEvent(new Event("change", { bubbles: true }))
  if (submit) press("Enter", el)
}

/** Selects options of a <select> by value or label, as Playwright's selectOptions; a message when it cannot. */
export async function select(el: Element, values: string[]): Promise<string | undefined> {
  if (!(el instanceof HTMLSelectElement)) return "Element is not a <select> element"
  if (secret(el)) return "This field holds a secret (a payment card's details); the user picks it."
  const refused = await ready(el, "visible", "enabled")
  if (refused) return refused
  const picked: HTMLOptionElement[] = []
  let remaining = values.slice()
  for (const option of el.options) {
    const label = normalizeWhiteSpace(option.label)
    const matches = (v: string) => v === option.value || v === option.label || normalizeWhiteSpace(v) === label
    if (!remaining.some(matches)) continue
    if (option.disabled || (option.parentElement instanceof HTMLOptGroupElement && option.parentElement.disabled)) return `Option "${option.label}" is not enabled`
    picked.push(option)
    if (!el.multiple) {
      remaining = []
      break
    }
    remaining = remaining.filter((v) => !matches(v))
  }
  if (remaining.length) return `Did not find some options: ${JSON.stringify(remaining)}`
  el.value = undefined as unknown as string
  for (const option of picked) option.selected = true
  el.dispatchEvent(new Event("input", { bubbles: true, composed: true }))
  el.dispatchEvent(new Event("change", { bubbles: true }))
}

const MODIFIERS: Record<string, "shiftKey" | "ctrlKey" | "altKey" | "metaKey"> = { Shift: "shiftKey", Control: "ctrlKey", Alt: "altKey", Meta: "metaKey" }
const ALIASES: Record<string, string> = { Shift: "ShiftLeft", Control: "ControlLeft", Alt: "AltLeft", Meta: "MetaLeft", "\n": "Enter", "\r": "Enter" }

/** A key by Playwright's names (buildLayoutClosure in server/input.ts, v1.65.1): a code of the US
 *  layout ("KeyA", "Digit1", "Tab"), whose shifted key Shift gives; an alias (Shift for ShiftLeft);
 *  or a character a key types ("a", "!"), never shifted. Anything else is Playwright's error. */
function keyFor(name: string) {
  const code = Object.hasOwn(ALIASES, name) ? ALIASES[name] : Object.hasOwn(USKeyboardLayout, name) ? name : undefined
  if (code) {
    const key = USKeyboardLayout[code]
    return { key: key.key, code, location: key.location ?? 0, shifted: code === name ? key.shiftKey : undefined }
  }
  for (const [code, key] of Object.entries(USKeyboardLayout))
    if (!key.location && ((key.key.length === 1 && key.key === name) || key.shiftKey === name)) return { key: name, code, location: 0, shifted: undefined }
  throw new Error(`Unknown key: "${name}"`)
}

/** Presses a key, or a combination such as "Shift+Tab", on the focused element of the page (not
 *  the chat's own UI: then the page's body), as Playwright's keyboard.press: keydown for each key
 *  in order, then keyup in reverse, with the flags of the modifiers down at the time. */
export function press(combo: string, el?: Element) {
  let target: Element = el ?? document.activeElement ?? document.body
  if (isPrivate(target)) target = document.body
  // Playwright's split: "+" joins keys, and is a key itself where one is expected ("Shift++", "+").
  const keys = combo.split(/(?<=[^+])\+/).map((k) => keyFor(k === "ControlOrMeta" ? (/Mac|iPhone|iPad/.test(navigator.platform) ? "Meta" : "Control") : k))
  const flags: KeyboardEventInit = {}
  const send = (type: "keydown" | "keyup", { key, code, location, shifted }: ReturnType<typeof keyFor>) => {
    if (flags.shiftKey && shifted) key = shifted
    if (Object.hasOwn(MODIFIERS, key)) flags[MODIFIERS[key]] = type === "keydown"
    return target.dispatchEvent(new KeyboardEvent(type, { key, code, location, bubbles: true, cancelable: true, composed: true, ...flags }))
  }
  let allowed = true
  for (const key of keys) allowed = send("keydown", key)
  for (const key of keys.toReversed()) send("keyup", key)
  if (allowed && keys.length === 1 && keys[0].key === "Enter") implicitSubmission(target)
}

// The fields that block implicit submission (WHATWG HTML 4.10.21.2).
const BLOCKING = new Set(["text", "search", "url", "tel", "email", "password", "date", "month", "week", "time", "datetime-local", "number"])

/** What Enter in a form field does (WHATWG HTML 4.10.21.2): a click event fired at the form's
 *  default button (button.click(): activation behaviour, focus unchanged) unless it is disabled, or
 *  with no default button, submission when only one field blocks it. The default button is the
 *  first submit button in tree order whose form owner is the form, image buttons included, which
 *  form.elements leaves out. */
function implicitSubmission(el: Element) {
  if (!(el instanceof HTMLInputElement) || !el.form || !BLOCKING.has(el.type)) return
  const form = el.form
  const root = form.getRootNode() as Document | ShadowRoot
  const button = [...root.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input")].find((e) => e.form === form && (e.type === "submit" || e.type === "image"))
  if (button) {
    if (!button.matches(":disabled")) button.click()
    return
  }
  if ([...form.elements].filter((e) => e instanceof HTMLInputElement && BLOCKING.has(e.type)).length === 1) form.requestSubmit()
}

/** Resolves once the page has stopped changing (300 ms without changes outside the chat's own UI),
 *  at most 3 s. */
export function settled(quiet = 300, max = 3000) {
  return new Promise<void>((done) => {
    let timer = setTimeout(finish, quiet)
    const cap = setTimeout(finish, max)
    const observer = new MutationObserver((records) => {
      const inChat = (r: MutationRecord) => {
        const node = r.target instanceof Element ? r.target : r.target.parentElement
        return !!node && isPrivate(node)
      }
      if (records.every(inChat)) return
      clearTimeout(timer)
      timer = setTimeout(finish, quiet)
    })
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
    function finish() {
      observer.disconnect()
      clearTimeout(timer)
      clearTimeout(cap)
      done()
    }
  })
}
