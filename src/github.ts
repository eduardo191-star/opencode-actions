/**
 * Minimal GitHub REST client built on fetch. No dependencies, works in Node 20+
 * and in the OpenCode MCP server.
 */

export interface RepoRef {
  owner: string
  repo: string
}

export interface GitHubOptions {
  token: string
  apiUrl?: string
  userAgent?: string
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly url: string,
    readonly body: string,
  ) {
    super(`GitHub ${method} ${url} -> ${status}: ${body.slice(0, 500)}`)
    this.name = "GitHubError"
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Retry a read that failed at the transport or gateway layer.
 *
 * The installer walks every repository in one run, and a single transient
 * "fetch failed" used to mark that repository as failed and fail the job even
 * though nothing was wrong with it. Reads are safe to replay; writes are not,
 * because the first attempt may already have been applied, so only GET is
 * retried.
 */
async function fetchWithRetry(url: string, init: RequestInit, method: string): Promise<Response> {
  const attempts = method === "GET" ? 3 : 1
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(url, init)
      if (method === "GET" && [502, 503, 504].includes(response.status) && attempt < attempts) {
        await sleep(attempt * 500)
        continue
      }
      return response
    } catch (error) {
      lastError = error
      if (attempt === attempts) throw error
      await sleep(attempt * 500)
    }
  }
  throw lastError
}

export class GitHub {
  readonly apiUrl: string
  private readonly token: string
  private readonly userAgent: string

  constructor(options: GitHubOptions) {
    this.token = options.token
    this.apiUrl = (options.apiUrl ?? "https://api.github.com").replace(/\/$/, "")
    this.userAgent = options.userAgent ?? "opencode-actions"
  }

  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    init: { headers?: Record<string, string>; raw?: boolean } = {},
  ): Promise<T> {
    const url = path.startsWith("http") ? path : `${this.apiUrl}${path}`
    const headers: Record<string, string> = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${this.token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": this.userAgent,
      ...init.headers,
    }
    if (body !== undefined) headers["content-type"] = "application/json"
    const response = await fetchWithRetry(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }, method)
    const text = await response.text()
    if (!response.ok) throw new GitHubError(response.status, method, url, text)
    if (init.raw) return text as unknown as T
    if (!text) return undefined as T
    return JSON.parse(text) as T
  }

  get<T = unknown>(path: string) {
    return this.request<T>("GET", path)
  }
  post<T = unknown>(path: string, body?: unknown) {
    return this.request<T>("POST", path, body)
  }
  patch<T = unknown>(path: string, body?: unknown) {
    return this.request<T>("PATCH", path, body)
  }
  put<T = unknown>(path: string, body?: unknown) {
    return this.request<T>("PUT", path, body)
  }
  delete<T = unknown>(path: string, body?: unknown) {
    return this.request<T>("DELETE", path, body)
  }

  /** Paginate a list endpoint, following the Link header. */
  async paginate<T = unknown>(path: string, maxPages = 10): Promise<T[]> {
    const out: T[] = []
    let next: string | undefined = path
    let pages = 0
    while (next && pages < maxPages) {
      const url = next.startsWith("http") ? next : `${this.apiUrl}${next}`
      const response = await fetch(url, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${this.token}`,
          "x-github-api-version": "2022-11-28",
          "user-agent": this.userAgent,
        },
      })
      if (!response.ok) throw new GitHubError(response.status, "GET", url, await response.text())
      out.push(...((await response.json()) as T[]))
      const link = response.headers.get("link") ?? ""
      const match = link.split(",").find((part) => part.includes('rel="next"'))
      const nextPart = match?.split(";")[0]?.replace(/[<>]/g, "").trim()
      next = nextPart || undefined
      pages++
    }
    return out
  }

  // ---------------------------------------------------------------- repo files

  async getFile(ref: RepoRef, path: string, refName?: string): Promise<{ content: string; sha: string } | null> {
    const query = refName ? `?ref=${encodeURIComponent(refName)}` : ""
    try {
      const data = await this.get<{ content: string; encoding: string; sha: string }>(
        `/repos/${ref.owner}/${ref.repo}/contents/${encodePath(path)}${query}`,
      )
      const content = data.encoding === "base64" ? Buffer.from(data.content, "base64").toString("utf8") : data.content
      return { content, sha: data.sha }
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null
      throw error
    }
  }

  async listDir(ref: RepoRef, path: string, refName?: string): Promise<{ name: string; path: string; type: string }[]> {
    const query = refName ? `?ref=${encodeURIComponent(refName)}` : ""
    try {
      return await this.get(`/repos/${ref.owner}/${ref.repo}/contents/${encodePath(path)}${query}`)
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return []
      throw error
    }
  }

  // ------------------------------------------------------------------- issues

  comment(ref: RepoRef, issueNumber: number, body: string) {
    return this.post(`/repos/${ref.owner}/${ref.repo}/issues/${issueNumber}/comments`, { body })
  }

  updateComment(ref: RepoRef, commentId: number, body: string) {
    return this.patch(`/repos/${ref.owner}/${ref.repo}/issues/comments/${commentId}`, { body })
  }

  getIssue(ref: RepoRef, number: number) {
    return this.get<Issue>(`/repos/${ref.owner}/${ref.repo}/issues/${number}`)
  }

  createIssue(ref: RepoRef, input: { title: string; body?: string; labels?: string[]; assignees?: string[] }) {
    return this.post<Issue>(`/repos/${ref.owner}/${ref.repo}/issues`, input)
  }

  updateIssue(ref: RepoRef, number: number, input: Record<string, unknown>) {
    return this.patch(`/repos/${ref.owner}/${ref.repo}/issues/${number}`, input)
  }

  addLabels(ref: RepoRef, number: number, labels: string[]) {
    return this.post(`/repos/${ref.owner}/${ref.repo}/issues/${number}/labels`, { labels })
  }

  addAssignees(ref: RepoRef, number: number, assignees: string[]) {
    return this.post(`/repos/${ref.owner}/${ref.repo}/issues/${number}/assignees`, { assignees })
  }

  // ------------------------------------------------------------ pull requests

  getPull(ref: RepoRef, number: number) {
    return this.get<PullRequest>(`/repos/${ref.owner}/${ref.repo}/pulls/${number}`)
  }

  listPullFiles(ref: RepoRef, number: number) {
    return this.paginate<PullFile>(`/repos/${ref.owner}/${ref.repo}/pulls/${number}/files?per_page=100`)
  }

  createPull(ref: RepoRef, input: { title: string; head: string; base: string; body?: string; draft?: boolean }) {
    return this.post<PullRequest>(`/repos/${ref.owner}/${ref.repo}/pulls`, input)
  }

  updatePull(ref: RepoRef, number: number, input: Record<string, unknown>) {
    return this.patch(`/repos/${ref.owner}/${ref.repo}/pulls/${number}`, input)
  }

  mergePull(
    ref: RepoRef,
    number: number,
    input: { commit_title?: string; commit_message?: string; merge_method?: "merge" | "squash" | "rebase" },
  ) {
    return this.put<{ merged: boolean; sha: string; message?: string }>(
      `/repos/${ref.owner}/${ref.repo}/pulls/${number}/merge`,
      input,
    )
  }

  /** Create a review, optionally with inline comments and a request-changes verdict. */
  createReview(
    ref: RepoRef,
    number: number,
    input: {
      body?: string
      event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES"
      comments?: { path: string; line: number; side?: "LEFT" | "RIGHT"; body: string }[]
    },
  ) {
    return this.post(`/repos/${ref.owner}/${ref.repo}/pulls/${number}/reviews`, input)
  }

  listReviews(ref: RepoRef, number: number) {
    return this.paginate(`/repos/${ref.owner}/${ref.repo}/pulls/${number}/reviews?per_page=100`)
  }

  // ----------------------------------------------------------------- branches

  /** The repository's own default branch, whatever it is called. */
  getRepository(ref: RepoRef) {
    return this.get<{ default_branch: string; name: string }>(`/repos/${ref.owner}/${ref.repo}`)
  }

  getRef(ref: RepoRef, branch: string) {
    return this.get<{ object: { sha: string } }>(`/repos/${ref.owner}/${ref.repo}/git/ref/heads/${branch}`)
  }

  createRef(ref: RepoRef, branch: string, sha: string) {
    return this.post(`/repos/${ref.owner}/${ref.repo}/git/refs`, { ref: `refs/heads/${branch}`, sha })
  }

  deleteRef(ref: RepoRef, branch: string) {
    return this.delete(`/repos/${ref.owner}/${ref.repo}/git/refs/heads/${branch}`)
  }

  // ------------------------------------------------------------------ commits

  getCommit(ref: RepoRef, sha: string) {
    return this.get<Commit>(`/repos/${ref.owner}/${ref.repo}/commits/${sha}`)
  }

  /**
   * A commit built from the API, without a checkout.
   *
   * Needed for a branch that has to exist with history before anything is in the
   * working tree: GitHub refuses to open a pull request whose head has no commits
   * beyond the base ("No commits between"), and Copilot's flow shows the draft
   * pull request first.
   */
  createCommit(
    ref: RepoRef,
    input: { message: string; tree: string; parents: string[]; author?: { name: string; email: string } },
  ) {
    return this.post<{ sha: string }>(`/repos/${ref.owner}/${ref.repo}/git/commits`, input)
  }

  createBlob(ref: RepoRef, content: string, encoding: "base64" | "utf-8" = "utf-8") {
    return this.post<{ sha: string }>(`/repos/${ref.owner}/${ref.repo}/git/blobs`, { content, encoding })
  }

  createTree(
    ref: RepoRef,
    input: {
      base_tree?: string
      tree: { path: string; mode?: string; type?: string; sha?: string; content?: string }[]
    },
  ) {
    return this.post<{ sha: string }>(`/repos/${ref.owner}/${ref.repo}/git/trees`, input)
  }

  getTree(ref: RepoRef, sha: string) {
    return this.get<{ sha: string }>(`/repos/${ref.owner}/${ref.repo}/git/trees/${sha}`)
  }

  updateRef(ref: RepoRef, branch: string, sha: string) {
    return this.patch(`/repos/${ref.owner}/${ref.repo}/git/refs/heads/${branch}`, { sha, force: false })
  }

  compare(ref: RepoRef, base: string, head: string) {
    return this.get<{
      status: string
      ahead_by: number
      behind_by: number
      files: PullFile[]
      commits: { sha: string; commit: { message: string } }[]
    }>(`/repos/${ref.owner}/${ref.repo}/compare/${base}...${head}`)
  }

  // ---------------------------------------------------------------- workflows

  listWorkflowRuns(ref: RepoRef, query: string) {
    return this.get<{ workflow_runs: WorkflowRun[] }>(`/repos/${ref.owner}/${ref.repo}/actions/runs?${query}`)
  }

  getWorkflowRun(ref: RepoRef, runId: number) {
    return this.get<WorkflowRun>(`/repos/${ref.owner}/${ref.repo}/actions/runs/${runId}`)
  }

  getWorkflowRunJobs(ref: RepoRef, runId: number) {
    return this.get<{ jobs: WorkflowJob[] }>(`/repos/${ref.owner}/${ref.repo}/actions/runs/${runId}/jobs?per_page=100`)
  }

  async getJobLog(ref: RepoRef, jobId: number) {
    return this.request<string>("GET", `/repos/${ref.owner}/${ref.repo}/actions/jobs/${jobId}/logs`, undefined, {
      raw: true,
    })
  }

  // ------------------------------------------------------------------- search

  searchIssues(query: string) {
    return this.get<{ items: Issue[] }>(`/search/issues?q=${encodeURIComponent(query)}&per_page=30`)
  }
}

// --------------------------------------------------------------------- types

export interface Issue {
  number: number
  title: string
  body: string | null
  state: string
  user: { login: string; type: string }
  labels: { name: string }[]
  pull_request?: unknown
  html_url: string
}

export interface PullRequest {
  number: number
  title: string
  body: string | null
  state: string
  draft: boolean
  merged: boolean
  labels?: { name: string }[]
  user: { login: string }
  base: { ref: string; sha: string }
  head: { ref: string; sha: string; repo: { full_name: string } | null }
  html_url: string
  changed_files: number
  additions: number
  deletions: number
  /** Null while GitHub is still computing it. */
  mergeable?: boolean | null
  mergeable_state?: string
  merge_commit_sha?: string | null
}

export interface PullFile {
  filename: string
  status: string
  additions: number
  deletions: number
  changes: number
  patch?: string
  previous_filename?: string
}

export interface Commit {
  sha: string
  commit: {
    message: string
    author: { name: string; date: string }
    /**
     * The tree this commit snapshots. The `/commits/{sha}` endpoint nests it
     * under `commit`, while the `git/commits` endpoint returns it at the top
     * level; the seed that starts a work branch reads both shapes.
     */
    tree?: { sha: string }
  }
  files?: PullFile[]
  stats?: { additions: number; deletions: number; total: number }
  /** The tree on a `git/commits` response. */
  tree?: { sha: string }
}

export interface WorkflowRun {
  id: number
  name: string
  path: string
  head_branch: string
  head_sha: string
  event: string
  status: string
  conclusion: string | null
  html_url: string
  pull_requests: { number: number; head: { ref: string } }[]
}

export interface WorkflowJob {
  id: number
  name: string
  conclusion: string | null
  steps: { name: string; conclusion: string | null; number: number }[]
}

// ------------------------------------------------------------------- helpers

function encodePath(path: string) {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")
}

/** Parse "owner/repo" or a full GitHub URL. */
export function parseRepo(input: string): RepoRef {
  const cleaned = input.trim().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "")
  const [owner, repo] = cleaned.split("/")
  if (!owner || !repo) throw new Error(`Invalid repository: ${input}`)
  return { owner, repo }
}

export function repoFromEnv(): RepoRef {
  const value = process.env.GITHUB_REPOSITORY
  if (!value) throw new Error("GITHUB_REPOSITORY is not set")
  return parseRepo(value)
}

export function tokenFromEnv(): string {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
  if (!token) throw new Error("GITHUB_TOKEN is required")
  return token
}
