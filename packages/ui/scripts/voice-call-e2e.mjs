// A real voice call, by hand (it needs keys and costs a few cents, so make test doesn't run it): examples/host with a
// model and ElevenLabs (Scribe and speech), the demo's one-AI call (DictationVoice), Chrome's fake microphone playing
// a spoken prompt once. It records what is said (each /voice/speech request) and, per sentence, how long it played
// against how long its audio is: a sentence cut off (a later step of the turn stopping it, before #218) shows short.
// Setup: say -o p.aiff "[[slnc 5000]] Run pwd, then ls in your home folder, telling me before each command what you
// are about to do. Then tell me what you found." && afconvert -f WAVE -d LEI16@16000 -c 1 p.aiff p.wav
// Run the host (examples/host README: -elevenlabs-key-env; the call is made as Maya), then:
// node packages/ui/scripts/voice-call-e2e.mjs packages/ui/node_modules/playwright-core http://localhost:<port> p.wav
import { resolve } from "node:path"
const [pw, base, wav] = process.argv.slice(2)
const { chromium } = await import(resolve(pw, "index.mjs"))
const browser = await chromium.launch({
  channel: "chrome",
  args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}%noloop`, "--autoplay-policy=no-user-gesture-required"],
})
const t0 = Date.now()
const at = () => ((Date.now() - t0) / 1000).toFixed(1)
const speech = []
try {
  const ctx = await browser.newContext()
  await ctx.grantPermissions(["microphone"])
  // Each spoken sentence plays in its own AudioContext (speech.ts), closed when it ends: how long it played (first
  // audio handed to the worklet to close) against how long its audio is (PCM bytes / 2 / rate).
  await ctx.addInitScript(() => {
    const plays = (window.__plays = [])
    const post = MessagePort.prototype.postMessage
    MessagePort.prototype.postMessage = function (msg, ...rest) {
      const p = this.__play
      if (p && msg?.type === "setFormat") p.rate = msg.sampleRate
      if (p && msg?.type === "buffer") (p.first ??= performance.now()), (p.bytes += msg.buffer.byteLength)
      return post.call(this, msg, ...rest)
    }
    const Node = window.AudioWorkletNode
    window.AudioWorkletNode = class extends Node {
      constructor(context, ...rest) {
        super(context, ...rest)
        const p = { bytes: 0, rate: 16000 }
        plays.push(p)
        context.__play = p
        this.port.__play = p
      }
    }
    const close = AudioContext.prototype.close
    AudioContext.prototype.close = function () {
      if (this.__play && this.__play.closed === undefined) this.__play.closed = performance.now()
      return close.call(this)
    }
  })
  const page = await ctx.newPage()
  page.on("console", (m) => /voice|error/i.test(m.text()) && console.log(`[${at()}] console.${m.type()}: ${m.text().slice(0, 200)}`))
  page.on("request", (r) => {
    if (!r.url().includes("/voice/speech")) return
    const e = { text: JSON.parse(r.postData() ?? "{}").text, start: at(), outcome: "pending" }
    speech.push(e)
    r.__e = e
  })
  page.on("requestfinished", (r) => r.__e && (r.__e.outcome = `done ${at()}`))
  page.on("requestfailed", (r) => r.__e && (r.__e.outcome = `FAILED ${at()} ${r.failure()?.errorText}`))
  await page.goto("about:blank")
  await page.goto(`${base}/`)
  await page.getByRole("button", { name: /Maya Okafor/ }).click()
  await page.waitForURL(`${base}/`)
  await page.getByRole("button", { name: /^Mode:/ }).click()
  await page.getByRole("menuitemradio", { name: "Bypass permissions" }).click()
  await page.getByRole("button", { name: /Start voice chat/ }).click()
  console.log(`[${at()}] call started`)
  // The turn: wait for a reply, then for it to end and the speech queue to drain.
  await page.waitForSelector('[data-role="assistant"]', { timeout: 60000 })
  await page.waitForFunction(() => !document.querySelector('[aria-label="Stop generating"]'), null, { timeout: 120000 })
  console.log(`[${at()}] turn ended`)
  let quiet = 0
  while (quiet < 6) {
    await page.waitForTimeout(1000)
    quiet = speech.some((e) => e.outcome === "pending") ? 0 : quiet + 1
  }
  // Until every sentence that got audio has stopped playing.
  await page.waitForFunction(() => window.__plays.every((p) => !p.bytes || p.closed !== undefined), null, { timeout: 60000 }).catch(() => console.log("still playing after 60 s"))
  const thread = await page.evaluate(() => [...document.querySelectorAll('[data-role="user"], [data-role="assistant"]')].map((m) => `${m.getAttribute("data-role")}: ${m.innerText.replace(/\n+/g, " | ").slice(0, 400)}`))
  console.log("THREAD", JSON.stringify(thread, null, 1))
  console.log("SPEECH", JSON.stringify(speech, null, 1))
  const plays = await page.evaluate(() => window.__plays.filter((p) => p.bytes).map((p) => ({ audio: +(p.bytes / 2 / p.rate).toFixed(2), played: p.first && p.closed ? +((p.closed - p.first) / 1000).toFixed(2) : null })))
  console.log("PLAYED", JSON.stringify(plays))
  const cut = plays.filter((p) => p.audio > 0 && (p.played === null || p.played < p.audio - 0.3))
  console.log(cut.length ? `CUT OFF: ${cut.length} of ${plays.length}` : `ALL PLAYED IN FULL: ${plays.length}`)
} finally {
  await browser.close()
}
