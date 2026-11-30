import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { fileURLToPath, URL } from "node:url"

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      // The protocol is shared with the bot, which owns the file. One import
      // path in the UI means a change to the event shape lands in both halves.
      "@shared": fileURLToPath(new URL("./shared", import.meta.url)),
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    outDir: "dist",
    // The Worker serves these files through the ASSETS binding, so a stable
    // directory and no sourcemaps in production.
    sourcemap: false,
    target: "es2022",
  },
  server: {
    // `npm run dev` talks to the deployed Worker by default; override with
    // VITE_API_ORIGIN for a local `wrangler dev`.
    proxy: {},
  },
})
