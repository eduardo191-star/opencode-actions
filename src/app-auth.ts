/**
 * GitHub App authentication, with no dependencies.
 *
 * A GitHub App authenticates in two steps:
 *   1. sign a short-lived RS256 JWT with the app's private key, to speak as the
 *      app itself (`/app`, `/app/installations`, `/installation/repositories`);
 *   2. exchange the app JWT for an *installation token*, which is the credential
 *      that can actually touch a repository.
 *
 * The difference matters. The installation token is scoped to the repositories
 * the app was installed on and to the permissions granted to it, so a workflow
 * that discovers repositories through the app can only ever write to the ones
 * the owner approved. `GITHUB_TOKEN` cannot do that: it is bound to the single
 * repository running the workflow.
 */

import { createSign } from "node:crypto"
import { GitHub } from "./github.js"

export interface AppCredentials {
  /** App id, not the client id. */
  appId: string
  /** PEM private key, with real newlines or escaped `\n`. */
  privateKey: string
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
}

/**
 * Sign the JWT GitHub accepts for an app.
 *
 * `iat` is backdated a minute because GitHub rejects a token issued in the
 * future, and the clock of the runner is not always exact. `exp` stays under
 * the ten-minute maximum.
 */
export function appJwt(credentials: AppCredentials, now = Date.now()): string {
  if (!/^\d+$/.test(String(credentials.appId).trim())) {
    throw new Error(`OPENCODE_APP_ID must be the numeric app id, got "${credentials.appId}"`)
  }
  const issued = Math.floor(now / 1000)
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))
  const payload = base64url(
    JSON.stringify({
      iat: issued - 60,
      exp: issued + 540,
      iss: String(credentials.appId).trim(),
    }),
  )
  const signer = createSign("RSA-SHA256")
  signer.update(`${header}.${payload}`)
  const signature = signer.sign(credentials.privateKey.replace(/\\n/g, "\n"))
  return `${header}.${payload}.${base64url(signature)}`
}

/** A client that speaks as the app itself. */
export function appClient(credentials: AppCredentials): GitHub {
  return new GitHub({ token: appJwt(credentials), userAgent: "opencode-actions-app" })
}

export interface Installation {
  id: number
  account: string | null
  repositorySelection: string
}

/** Map an installed account to its installation id. */
export async function findInstallation(
  app: GitHub,
  owner: string,
  repo?: string,
): Promise<Installation | null> {
  const path = repo ? `/repos/${owner}/${repo}/installation` : `/users/${owner}/installation`
  try {
    const data = await app.get<any>(path)
    return {
      id: data.id,
      account: data.account?.login ?? null,
      repositorySelection: data.repository_selection ?? "selected",
    }
  } catch (error: any) {
    if (error?.status === 404) return null
    throw error
  }
}

export interface InstallationToken {
  token: string
  expiresAt: string
}

/** Exchange the app JWT for the token that acts on repositories. */
export async function installationToken(
  credentials: AppCredentials,
  installationId: number,
): Promise<InstallationToken> {
  const app = appClient(credentials)
  const data = await app.post<any>(`/app/installations/${installationId}/access_tokens`, {})
  return { token: data.token, expiresAt: data.expires_at }
}

/**
 * Every repository the app can reach.
 *
 * `GET /installation/repositories` does **not** accept the app JWT: it answers
 * `401 Bad credentials` even though `/app/installations` works with the same
 * token. It needs an installation token, so one is minted per installation.
 *
 * This is also the honest discovery primitive: the list is exactly what the
 * owner granted, so a repository the app was not given can never be found.
 */
export async function installationRepos(
  app: GitHub,
  credentials: AppCredentials,
): Promise<
  {
    owner: string
    repo: string
    private: boolean
    archived: boolean
    disabled: boolean
    fork: boolean
  }[]
> {
  const installations = await app.get<any[]>("/app/installations?per_page=100")
  const out: {
    owner: string
    repo: string
    private: boolean
    archived: boolean
    disabled: boolean
    fork: boolean
  }[] = []

  for (const installation of installations ?? []) {
    const owner = installation.account?.login
    if (!owner) continue
    let token: string
    try {
      token = (await installationToken(credentials, installation.id)).token
    } catch {
      // An installation that cannot mint a token (suspended, revoked) is
      // skipped rather than failing discovery for every other account.
      continue
    }
    const client = new GitHub({ token, userAgent: "opencode-actions-app" })
    let page = 1
    for (;;) {
      const data = await client.get<any>(`/installation/repositories?per_page=100&page=${page}`)
      const repos = data.repositories ?? []
      for (const repo of repos) {
        out.push({
          owner: repo.owner?.login ?? owner,
          repo: repo.name,
          private: Boolean(repo.private),
          archived: Boolean(repo.archived),
          disabled: Boolean(repo.disabled),
          fork: Boolean(repo.fork),
        })
      }
      if (repos.length < 100) break
      page++
      if (page > 20) break
    }
  }
  return out
}

/**
 * Credentials from the environment, when the workflow carries them.
 *
 * Returns `null` rather than throwing so every entry point keeps working with a
 * plain token: the app is an upgrade, not a hard requirement.
 */
export function appCredentialsFromEnv(env: NodeJS.ProcessEnv = process.env): AppCredentials | null {
  const appId = env.OPENCODE_APP_ID ?? env.INPUT_APP_ID
  const privateKey = env.OPENCODE_APP_PRIVATE_KEY ?? env.INPUT_APP_PRIVATE_KEY
  if (!appId || !privateKey) return null
  return { appId: appId.trim(), privateKey: privateKey.trim() }
}
