import { chmod } from "node:fs/promises"
for (const file of ["dist/cli.js", "dist/mcp-server.js"]) {
  try { await chmod(file, 0o755) } catch {}
}
