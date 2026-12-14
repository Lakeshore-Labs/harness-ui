import { test } from "node:test"
import assert from "node:assert/strict"
import { captionOf, shortPlainAnswer } from "../src/caption.ts"

const answer = (text: string) => ({ role: "assistant", status: { type: "complete" }, content: [{ type: "text", text }] })
const ask = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
const app = { role: "assistant", status: { type: "complete" }, content: [{ type: "tool-call", mcp: { app: { resourceUri: "ui://get-time/mcp-app.html" } } }] }

test("a short answer is its caption", () => {
  assert.equal(captionOf([ask("Hi?"), answer("Hello.")]), "Hello.")
})

test("an answer whose turn opened an app is no caption, even after a message sent while it ran", () => {
  // As claude-32-steer-app: the app's call, the person's steer, then the text that ends the turn.
  assert.equal(captionOf([ask("A story with the time."), app, ask("Make the story only three sentences long."), answer("Server time: 15:17.")]), "")
})

test("text beside an app's call doesn't end the turn: the answer after it is no caption", () => {
  const commentary = { ...app, content: [{ type: "text", text: "Opening the clock." }, ...app.content] }
  assert.equal(captionOf([ask("Time?"), commentary, answer("Done.")]), "")
})

test("an app in an earlier turn doesn't stop this one's caption", () => {
  assert.equal(captionOf([ask("Time?"), app, answer("It's 15:17."), ask("Thanks."), answer("You're welcome.")]), "You're welcome.")
})

test("plain text only: markdown, lists of any kind and rules open the conversation", () => {
  for (const md of ["1) first", "1. first", "- item", "---", "**bold**", "`code`", "# Title", "a\nb", "[x](https://e.com)", "~~gone~~", "| a |\n| - |", "a\rb", "a&#10;b", "1\\) first"])
    assert.equal(shortPlainAnswer(md), false, md)
  for (const text of ["It's 3 pm in Lahore.", "Done ✅", "Sales were up 4% (week on week)."]) assert.equal(shortPlainAnswer(text), true, text)
})
