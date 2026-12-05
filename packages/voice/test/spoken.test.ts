// What a call says of an answer (src/spoken.ts): Open WebUI's cleanup and sentence split, appbox's cut at the first
// block, and the sentences dispatched as the answer streams.
import assert from "node:assert/strict"
import { test } from "node:test"
import { sentencesToSay, spokenSentences, spokenText } from "../src/spoken.ts"

test("markdown marks go and their words stay; code blocks, tables and emoji go", () => {
  assert.equal(spokenText("**Paris** is the `capital` 🇫🇷 of [France](https://fr.example)."), "Paris is the capital  of France.")
  assert.equal(spokenText("Before.\n```js\nlet x = 1\n```\nAfter."), "Before.\nAfter.")
  assert.equal(spokenText("| a | b |\n|---|---|").trim(), "")
})

test("only the prose before the first list, table, heading, quote or code fence is said", () => {
  const answer = "Windows leads on desktops by a wide margin these days, by most counts.\n\n- Windows: 70%\n- macOS: 15%\n\nThat's the picture."
  assert.deepEqual(spokenSentences(answer), ["Windows leads on desktops by a wide margin these days, by most counts."])
  for (const block of ["# Heading", "#Heading", "| a | b |", "> quote", "```", "1. first", "1) first", "* item"])
    assert.deepEqual(spokenSentences(`A first sentence that is long enough to stand alone here.\n${block}\nhidden`), [
      "A first sentence that is long enough to stand alone here.",
    ])
})

test("a short sentence is joined to the next", () => {
  assert.deepEqual(spokenSentences("Sure. I'll check the weather in Paris for you right now, one moment."), [
    "Sure. I'll check the weather in Paris for you right now, one moment.",
  ])
})

test("as the answer streams, a sentence is said once the next one starts, and never one past the prose", () => {
  const answer =
    "I'll create a graph of the most common operating systems for you. Windows leads by a wide margin on desktops today.\n\n- Windows: 70%\n- macOS: 15%\n\nThat's the picture."
  const said: { at: number; sentence: string }[] = []
  for (let n = 1; n <= answer.length; n++)
    for (const sentence of sentencesToSay(answer.slice(0, n), said.length, n === answer.length)) said.push({ at: n, sentence })
  assert.deepEqual(
    said.map((s) => s.sentence),
    ["I'll create a graph of the most common operating systems for you.", "Windows leads by a wide margin on desktops today."],
  )
  assert.equal(said[0].at, answer.indexOf("Windows") + 1, "the first sentence goes as soon as the second begins")
})

test("a final text says what was held back", () => {
  assert.deepEqual(sentencesToSay("Done.", 0, false), [])
  assert.deepEqual(sentencesToSay("Done.", 0, true), ["Done."])
})
