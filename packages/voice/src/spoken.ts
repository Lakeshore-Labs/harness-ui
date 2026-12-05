// The part of an answer worth saying aloud: Open WebUI's removeFormattings and cleanText
// (src/lib/utils/index.ts@main:1042-1081), with its removeEmojis. Code blocks, tables and emoji go; markdown marks go
// and their words stay. The chat keeps the whole answer.
// removeEmojis' /\p{RGI_Emoji}/gv, built at run time: the v flag is past this package's compile target (ES2023).
const emoji = new RegExp("\\p{RGI_Emoji}", "gv")

export function spokenText(content: string): string {
  return content
    .trim()
    .replace(emoji, "") // Emoji (removeEmojis)
    .replace(/(```[\s\S]*?```)/g, "") // Code blocks
    .replace(/^\|.*\|$/gm, "") // Tables
    .replace(/(?:\*\*|__)(.*?)(?:\*\*|__)/g, "$1") // Bold
    .replace(/(?:[*_])(.*?)(?:[*_])/g, "$1") // Italic
    .replace(/~~(.*?)~~/g, "$1") // Strikethrough
    .replace(/`([^`]+)`/g, "$1") // Inline code
    .replace(/!?\[([^\]]*)\](?:\([^)]+\)|\[[^\]]*\])/g, "$1") // Links & images
    .replace(/^\[[^\]]+\]:\s*.*$/gm, "") // Reference definitions
    .replace(/^#{1,6}\s+/gm, "") // Headers
    .replace(/^\s*[-*+]\s+/gm, "") // Lists
    .replace(/^\s*(?:\d+\.)\s+/gm, "") // Numbered lists
    .replace(/^\s*>[> ]*/gm, "") // Blockquotes
    .replace(/^\s*:\s+/gm, "") // Definition lists
    .replace(/\[\^[^\]]*\]/g, "") // Footnotes
    .replace(/\n{2,}/g, "\n") // Multiple newlines
}

// What of an answer is said in a call: its prose up to its first list, table, heading, quote or code fence, as
// appbox's voice speaks it (appbox docs/assistant.md@3c36383ce item 12); the chat shows all of it.
// Its block test is appbox's prose() (platform/web/src/assistant/voice.tsx@3c36383ce): a line starting a list item
// ("-", "*", "+", "1." or "1)"), or "|", "#", ">" or a code fence.
function prose(content: string): string {
  const block = content.search(/(^|\n)[ \t]*([-*+][ \t]|\d+[.)][ \t]|[|#>]|```)/)
  return (block >= 0 ? content.slice(0, block) : content).trim()
}

// Open WebUI's extractSentences and extractSentencesForAudio (src/lib/utils/index.ts@main:1140-1205), over the prose:
// sentences split at punctuation or newlines, code blocks kept whole, each made speakable, and a short one (fewer
// than 4 words or 50 characters) joined to the next.
const codeBlockRegex = /```[\s\S]*?```/g

export function spokenSentences(content: string): string[] {
  const codeBlocks: string[] = []
  let index = 0
  const text = prose(content).replace(codeBlockRegex, (match) => {
    const placeholder = `\u0000${index}\u0000`
    codeBlocks[index++] = match
    return placeholder
  })
  const sentences = text
    .split(/(?<=[.!?])\s+|\n+/)
    // eslint-disable-next-line no-control-regex -- Open WebUI's placeholder for a code block is a NUL-wrapped index
    .map((sentence) => sentence.replace(/\u0000(\d+)\u0000/g, (_, idx) => codeBlocks[Number(idx)]))
    .map(spokenText)
    .filter(Boolean)
  return sentences.reduce((merged, current) => {
    const last = merged.length - 1
    if (last >= 0 && (merged[last].split(/\s+/).length < 4 || merged[last].length < 50)) merged[last] += ` ${current}`
    else merged.push(current)
    return merged
  }, [] as string[])
}

// Of an answer's text as it streams, the sentences to say now, `said` of them said already: Open WebUI's
// dispatchCallOverlayAudio (src/lib/components/chat/Chat.svelte@0666e59d2). Until the text is final, the last
// sentence may be unfinished and waits, and so does a short one (fewer than 4 words or 50 characters), which may yet
// be joined to the next; once final, all the rest.
export function sentencesToSay(text: string, said: number, final: boolean): string[] {
  const parts = spokenSentences(text)
  const next = (final ? parts : parts.slice(0, -1)).slice(said)
  if (final) return next
  const short = next.findIndex((s) => s.split(/\s+/).length < 4 || s.length < 50)
  return short === -1 ? next : next.slice(0, short)
}
