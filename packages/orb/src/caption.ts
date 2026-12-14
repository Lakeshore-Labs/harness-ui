// What may rise over the orb as a caption: the last answer, alone, when nothing of its turn needs the conversation.
import { fromMarkdown } from "mdast-util-from-markdown"
import { gfmFromMarkdown } from "mdast-util-gfm"
import { gfm } from "micromark-extension-gfm"

type Message = {
  role: string
  status?: { type: string }
  content: readonly { type: string; text?: string; mcp?: { app?: { resourceUri?: string } } }[]
}
const hasApp = (m: Message) => m.content.some((p) => p.type === "tool-call" && p.mcp?.app?.resourceUri?.startsWith("ui://"))
const textOf = (m: Message) =>
  m.content
    .flatMap((p) => (p.type === "text" && p.text ? [p.text] : []))
    .join(" ")
    .trim()

/** The last answer's text, once it is complete; "" when it is not, or when its turn has an MCP app, which opens the
 *  conversation, where the app is. The turn is every message since the last answer the person was shown (an
 *  assistant message with text): the agent's tool calls (an app among them) may be in an earlier message of it than
 *  the text that ends it, and a message the person sent while it ran (a steer) is in it too. */
export function captionOf(messages: readonly Message[]) {
  const m = messages.at(-1)
  if (m?.role !== "assistant" || m.status?.type !== "complete") return ""
  // An answer shown is one with text and no app: text beside an app's call is the turn's commentary, not its end.
  const shown = messages.findLastIndex((x, i) => i < messages.length - 1 && x.role === "assistant" && textOf(x) && !hasApp(x))
  return messages.slice(shown + 1).some(hasApp) ? "" : textOf(m)
}

// An answer this long or shorter is a caption; a longer one opens the conversation.
const SHORT = 240
// A caption is plain text: an answer with markdown (a list, bold, code, a table, a rule, more than one paragraph or
// line) opens the conversation, where it is drawn as the thread draws it. Plain is what the thread's own parser
// (remark with GFM, markdown-text.tsx) reads as one paragraph of text alone.
const plain = (text: string) => {
  const [block, ...more] = fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children
  // No line break however written (\r, &#10;), and no escape, whose backslash the caption would show.
  return (
    !more.length &&
    block?.type === "paragraph" &&
    block.children.every((c) => c.type === "text" && !/[\r\n]/.test(c.value)) &&
    !/[\r\n\\]/.test(text)
  )
}

/** Which answers rise as a caption by default: short plain text. */
export const shortPlainAnswer = (text: string) => text.length <= SHORT && plain(text)
