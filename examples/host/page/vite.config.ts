import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

// The page is built and embedded in the host (page.go), which serves it at /desktop/ beside the routes it calls:
// /me, /agent and /storage. It is not served by Vite's dev server: harness-ui's and databox's packages are source.
export default defineConfig({
  base: "/desktop/",
  plugins: [react(), tailwindcss()],
})
