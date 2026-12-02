/**
 * The branch guard: an agent task must land its work on the task's own branch,
 * never on the default branch or another task's branch.
 *
 * These tests drive the MCP server over stdio the way OpenCode does, against a
 * real local remote, so the refusal is the server's actual answer and not a
 * mocked one.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync, spawn } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const serverJs = require.resolve("../dist/mcp-server.js")

function upstream(dir: string) {
  mkdirSync(dir, { recursive: true })
  const g = (args: string[]) => spawnSync("git", args, { cwd: dir, stdio: "pipe" })
  g(["init", "-q", "-b", "main", "."])
  g(["config", "user.email", "t@t"])
  g(["config", "user.name", "t"])
  writeFileSync(join(dir, "README.md"), "seed\n")
  g(["add", "-A"])
  g(["commit", "-qm", "seed"])
  g(["remote", "add", "origin", dir])
  return dir
}

/** A GitHub stub is unnecessary here: the refusal fires before any HTTP call. */

test("the merge tool refuses agent-side merges before touching the network", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bg-"))
  try {
    upstream(dir)
    const env = {
      ...process.env,
      GITHUB_TOKEN: "unused",
      GITHUB_REPOSITORY: "owner/repo",
      OPENCODE_ACTIONS_CONFIG: "",
    }
    const call = (name: string, args: Record<string, unknown>) =>
      new Promise<string>((resolve) => {
        const child = spawn(process.execPath, [serverJs], { env, stdio: ["pipe", "pipe", "pipe"] })
        let out = ""
        child.stdout.on("data", (c) => (out += c))
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n")
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }) + "\n")
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }) + "\n")
        child.stdin.end()
        // Give the server a moment to answer, then take whatever arrived. The
        // whole suite runs in parallel, so a cold Node start can take more than
        // a second on a loaded runner; 1.5s made this test flaky, not the guard.
        setTimeout(() => {
          child.kill()
          resolve(out)
        }, 5000)
      })

    const out = await call("github_merge_pull_request", { number: 1 })
    assert.ok(out.includes("maintainer command"), `the merge tool must refuse: ${out}`)
    assert.ok(!out.includes("Merged"), "no merge happened")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
