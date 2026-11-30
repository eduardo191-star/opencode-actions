import { defineConfig } from "vitest/config"
import { fileURLToPath, URL } from "node:url"

export default defineConfig({
  resolve: {
    alias: {
      "@shared": fileURLToPath(new URL("./shared", import.meta.url)),
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    // The timeline and the diff are pure functions; nothing here needs a DOM.
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
})
