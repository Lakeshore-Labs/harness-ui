// A host with its own Tailwind and theme imports components.css alone (README, "Styles"), so
// everything the components need is there: globals.css (the standalone page's) holds only what a
// host brings itself: Tailwind and its reset, the fonts, the default colors (tokens.css), the base
// layer. A component's styles there (#197 put its typography and utilities there) are missing in
// every host. Usage: node packages/ui/scripts/styles-check.mjs
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../src/styles/globals.css"), "utf8")
const allowed = [/^@import "(tailwindcss|@fontsource-variable\/[^"]+|\.\/tokens\.css|\.\/components\.css)";$/, /^@custom-variant dark /, /^@layer base \{$/]
// Top-level statements: lines outside any block, comments left out.
let depth = 0
const stray = []
for (const line of css.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((l) => l.trim())) {
  if (line && depth === 0 && !allowed.some((r) => r.test(line))) stray.push(line)
  depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length
}
console.log(stray.length ? `FAIL globals.css has what components.css needs:\n  ${stray.join("\n  ")}` : "PASS globals.css holds only what a host brings itself")
process.exit(stray.length ? 1 : 0)
