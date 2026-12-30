#!/bin/sh
# Checks that a consumer can use @harness-ui/ui and @harness-ui/react as installed from their packed
# tarballs, with a stock @assistant-ui/react (no patch): its tsc accepts them and its Vite build
# bundles them (the packages ship TypeScript source, so a package the source needs must be
# installed with them). The consumer is a scratch project outside the workspace, set up as README
# says: the MCPbox peer, React 19 and its types, node types, Vite with React and Tailwind 4, strict, bundler
# resolution. It imports every public entry of both packages (their `exports`, each pattern's files
# as the tarball has them), with nothing else installed: ext-apps and the MCP client are the
# packages' own dependencies. Once for each @assistant-ui/react version given (pnpm
# overrides), by default the version installed in the workspace.
# Usage: packages/ui/scripts/consumer-check.sh [version...]   (needs pnpm, network and a `pnpm install` of the repo; run from anywhere)
set -eu
root=$(cd "$(dirname "$0")/../../.." && pwd)
cd "$root/packages/ui"
[ $# -gt 0 ] || set -- "$(node -p "require('./node_modules/@assistant-ui/react/package.json').version")"
mcpbox=$(node -p "require('./package.json').devDependencies['@lakeshore-labs/mcpbox']")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
(cd "$root/packages/agent-react" && pnpm pack --out "$tmp/react.tgz" >/dev/null)
(cd "$root/packages/ui" && pnpm pack --out "$tmp/ui.tgz" >/dev/null)

for version in "$@"; do
  echo "consumer-check: @assistant-ui/react $version"
  rm -rf "$tmp/consumer"
  mkdir "$tmp/consumer"
  cd "$tmp/consumer"
  cat > package.json <<JSON
{
  "name": "consumer",
  "private": true,
  "type": "module",
  "dependencies": {
    "@harness-ui/react": "file:../react.tgz",
    "@harness-ui/ui": "file:../ui.tgz",
    "@lakeshore-labs/mcpbox": "$mcpbox",
    "@tailwindcss/vite": "^4",
    "@types/node": "^24",
    "@types/react": "^19",
    "@types/react-dom": "^19",
    "@vitejs/plugin-react": "^6",
    "react": "^19",
    "react-dom": "^19",
    "tailwindcss": "^4",
    "typescript": "~6.0.2",
    "vite": "^8.3.8"
  }
}
JSON
  cat > pnpm-workspace.yaml <<YAML
overrides:
  '@assistant-ui/react': '$version'
YAML
  cat > tsconfig.json <<'JSON'
{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "bundler",
    "jsx": "react-jsx",
    "types": ["node"],
    "skipLibCheck": true,
    "strict": true,
    "noEmit": true
  },
  "include": ["main.ts", "env.d.ts"]
}
JSON
  echo 'declare module "*.css"' > env.d.ts
  cat > vite.config.ts <<'TS'
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({ plugins: [react(), tailwindcss()], logLevel: "warn", build: { chunkSizeWarningLimit: 1e9 } })
TS
  cat > index.html <<'HTML'
<!doctype html>
<html><body><script type="module" src="/main.ts"></script></body></html>
HTML
  pnpm install --prefer-offline
  installed=$(ls node_modules/.pnpm | sed -n 's/^@assistant-ui+react@\([^_]*\).*/\1/p' | sort -u | tr '\n' ' ')
  [ "$installed" = "$version " ] || { echo "consumer-check: installed @assistant-ui/react $installed, not $version"; exit 1; }

  # main.ts: an import of each entry.
  node --input-type=module - > main.ts <<'JS'
import { readFileSync, readdirSync } from "node:fs"
import { join, relative } from "node:path"
const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]))
const entries = []
for (const name of ["@harness-ui/react", "@harness-ui/ui"]) {
  const dir = join("node_modules", name)
  const { exports } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
  for (const [key, target] of Object.entries(exports)) {
    if (!key.includes("*")) {
      entries.push(join(name, key))
      continue
    }
    const [pre, post] = target.split("*")
    for (const f of files(dir).map((f) => "./" + relative(dir, f)))
      if (f.startsWith(pre) && f.endsWith(post) && f.length > pre.length + post.length) entries.push(join(name, key.replace("*", f.slice(pre.length, f.length - post.length))))
  }
}
// A target a more specific key also matches (./page/tools under ./page/*) is that key's: dedupe.
const seen = [...new Set(entries)]
const lines = seen.map((e, i) => (e.endsWith(".css") ? `import "${e}"` : `import * as m${i} from "${e}"`))
lines.push(`console.log(${seen.map((e, i) => (e.endsWith(".css") ? null : `m${i}`)).filter(Boolean).join(", ")})`)
console.log(lines.join("\n"))
JS
  echo "  $(grep -c '^import' main.ts) entries: tsc, vite build"
  pnpm exec tsc --noEmit
  pnpm exec vite build >/dev/null
  cd "$root"
done
echo "consumer-check: ok"
