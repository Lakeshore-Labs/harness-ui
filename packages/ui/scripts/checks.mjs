// The browser checks (*-check.mjs beside this file), one after another: each replays a recording or a scripted view
// in the demo app, with playwright-core (this package's devDependency) driving the installed Google Chrome
// (channel "chrome"). Exits 1 if any fails. `pnpm --filter @harness-ui/ui checks`; make test runs it.
import { spawnSync } from "node:child_process"
import { readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const checks = readdirSync(here).filter((f) => f.endsWith("-check.mjs")).sort()
const failed = []
for (const check of checks) {
  console.log(`\n== ${check}`)
  const { status } = spawnSync(process.execPath, [join(here, check)], { stdio: "inherit" })
  if (status !== 0) failed.push(check)
}
console.log(failed.length ? `\n${failed.length} of ${checks.length} checks failed: ${failed.join(", ")}` : `\nall ${checks.length} checks passed`)
process.exit(failed.length ? 1 : 0)
