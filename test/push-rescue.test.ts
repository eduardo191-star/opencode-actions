/**
 * The push that is refused must not be the work that is lost.
 *
 * Every test here exists because a real run lost real work:
 *
 *   - `kaeru` #5, 2026-11-30: a finished change, ninety-four tool calls, and the
 *     push refused because the remote URL carried the checkout's token. The runner
 *     was recycled with the commit still in it, and the issue got an apology.
 *   - every "No commits between main and …" reply: the seed commit was created
 *     with a commit sha in the `tree` field, GitHub refused it, the branch stayed
 *     at the base and no pull request could ever open.
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"

import { PushRejected, pushViaApi } from "../dist/git.js"
import { DEFAULT_CONFIG } from "../dist/config.js"
import { mergeConfig } from "../dist/loader.js"

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pushrescue-"))
  const run = (args: string, input?: string) =>
    execFileSync("sh", ["-c", args], { cwd: dir, input, encoding: "utf8" })
  run("git init -q -b main")
  run("git config user.email t@t && git config user.name t")
  writeFileSync(join(dir, "README.md"), "base\n")
  run("git add -A && git commit -qm base")
  return dir
}

test("PushRejected carries the branch and the detail", () => {
  const error = new PushRejected("workflow `x.yml` needs the workflows scope", "opencode/issue-1")
  assert.equal(error.branch, "opencode/issue-1")
  assert.match(error.message, /git push rejected/)
  assert.match(error.message, /x\.yml/)
})

test("pushViaApi lands the local commit as blobs, a tree and a commit", async () => {
  const dir = repo()
  const run = (args: string) => execFileSync("sh", ["-c", args], { cwd: dir, encoding: "utf8" })
  writeFileSync(join(dir, "src.txt"), "the change\n")
  run("git add -A && git commit -qm 'feat: the change'")

  const created: string[] = []
  const github = {
    createBlob: async (_repo: unknown, content: string) => {
      created.push(`blob ${Buffer.from(content, "base64").toString()}`)
      return { sha: `blob-${created.length}` }
    },
    createTree: async (_repo: unknown, input: { base_tree: string; tree: { path: string }[] }) => {
      created.push(`tree ${input.base_tree} [${input.tree.map((entry) => entry.path).join(",")}]`)
      return { sha: "tree-1" }
    },
    createCommit: async (_repo: unknown, input: { message: string; tree: string; parents: string[] }) => {
      created.push(`commit ${input.message.split("\n")[0]} parent=${input.parents[0].slice(0, 7)}`)
      return { sha: "new-sha" }
    },
    updateRef: async (_repo: unknown, branch: string, sha: string) => {
      created.push(`updateRef ${branch} ${sha}`)
      return {}
    },
    getCommit: async () => ({ sha: "parent", tree: { sha: "parent-tree" } }),
  }

  const result = await pushViaApi(dir, "opencode/issue-1", github, { owner: "o", repo: "r" }, DEFAULT_CONFIG)
  assert.ok(result, "the rescue should succeed")
  assert.equal(result!.sha, "new-sha")
  assert.equal(created[0], "blob the change\n")
  assert.equal(created[1], "tree parent-tree [src.txt]")
  assert.match(created[2]!, /^commit feat: the change parent=[0-9a-f]{7}$/)
  assert.equal(created[3], "updateRef opencode/issue-1 new-sha")
  rmSync(dir, { recursive: true, force: true })
})

test("pushViaApi refuses to land workflow writes the policy refuses", async () => {
  const dir = repo()
  const run = (args: string) => execFileSync("sh", ["-c", args], { cwd: dir, encoding: "utf8" })
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true })
  writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "on: push\n")
  run("git add -A && git commit -qm 'edit the workflow'")

  const denied = mergeConfig(DEFAULT_CONFIG, { bot: { permissions: { edit_workflows: "deny" } } })
  const calls: string[] = []
  await assert.rejects(
    pushViaApi(
      dir,
      "opencode/issue-1",
      { createBlob: async () => (calls.push("blob"), { sha: "b" }) },
      { owner: "o", repo: "r" },
      denied,
    ),
    /Refusing to modify workflow files/,
    "a policy refusal must not be worked around through the API",
  )
  assert.deepEqual(calls, [], "no blob was created")
})

test("pushViaApi reports a commit with no parent instead of inventing one", async () => {
  const dir = repo()
  // A root commit has no `HEAD~1`; the rescue has nothing to anchor to and says
  // so rather than fabricating history.
  execFileSync("sh", ["-c", "git checkout -q --orphan fresh && git rm -rqf . && echo hi > a && git add -A && git commit -qm root"], { cwd: dir })
  const result = await pushViaApi(dir, "opencode/issue-1", { createBlob: async () => ({ sha: "b" }) }, { owner: "o", repo: "r" }, DEFAULT_CONFIG)
  assert.equal(result, null)
  rmSync(dir, { recursive: true, force: true })
})

test("the seed commit is created with a tree, not a commit sha", async () => {
  // Regression for "No commits between main and …": `createCommit` received the
  // base's commit sha as `tree`, GitHub answered 422, the branch stayed at the
  // base and no pull request could ever open.
  const { prepareWork } = await import("../dist/implement.js")
  const seen: unknown[] = []
  const github = {
    getRepository: async () => ({ default_branch: "main" }),
    getRef: async () => ({ object: { sha: "commit-sha" } }),
    getCommit: async () => ({ sha: "commit-sha", tree: { sha: "tree-sha" } }),
    compare: async () => ({ status: "identical", ahead_by: 0, behind_by: 0, files: [], commits: [] }),
    createCommit: async (_ref: unknown, input: { tree: string; parents: string[] }) => {
      seen.push(input)
      return { sha: "seeded" }
    },
    updateRef: async () => ({}),
    createRef: async () => ({}),
    paginate: async () => [],
    createPull: async () => ({ number: 1, html_url: "u" }),
  }

  const prepared = await prepareWork(
    { github, repo: { owner: "o", repo: "r" }, config: DEFAULT_CONFIG },
    { issueNumber: 1, title: "t", body: "" },
  )
  assert.ok(!("rejected" in prepared) && prepared.pr?.number === 1)
  assert.equal(seen.length, 1)
  assert.equal(seen[0]!.tree, "tree-sha")
  assert.deepEqual(seen[0]!.parents, ["commit-sha"])
  assert.match(String(seen[0]!.message), /^chore: start work on opencode\/issue-1-t/)
})

