/**
 * The route table, in one place.
 *
 * `runPath` exists so a link is built the same way everywhere: a route changed in
 * one component and not another is a dead link that looks like a missing run.
 */

export function runPath(id: number): string {
  return `/runs/${id}`
}

export function repoPath(fullName: string): string {
  return `/r/${fullName}`
}

export const PATHS = {
  home: "/",
  runs: "/runs",
  repo: (owner: string, name: string) => `/r/${owner}/${name}`,
  launch: "/launch",
  config: "/config",
  run: runPath,
} as const
