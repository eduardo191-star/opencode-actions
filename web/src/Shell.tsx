/**
 * The frame: who is signed in, where you are, and what you can reach.
 *
 * The sign-in gate is here rather than in a route guard because there is exactly
 * one thing an unauthenticated visitor can do — sign in — and rendering a shell
 * around a login button is a worse answer than a page that is only the button.
 */

import { useQuery } from "@tanstack/react-query"
import { NavLink, Outlet, useLocation } from "react-router-dom"
import { auth, listRepos, me } from "./client"

export function Shell() {
  const location = useLocation()
  const { data: who, isLoading } = useQuery({ queryKey: ["me"], queryFn: me, staleTime: 60_000 })

  // The OAuth callback redirects with `?error=`; showing it is the difference
  // between "nothing happened" and "GitHub refused".
  const error = new URLSearchParams(location.search).get("error")

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <span className="h-5 w-5 animate-spin rounded-full border-2 border-ink-faint border-t-transparent" aria-label="loading" />
      </div>
    )
  }

  if (!who?.viewer) return <SignIn error={error} />

  return (
    <div className="flex min-h-full flex-col">
      <TopBar login={who.viewer.login} avatarUrl={who.viewer.avatarUrl} name={who.viewer.name} />
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6">
        <Outlet />
      </main>
      <footer className="border-t border-line px-4 py-3">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3 text-[11px] text-ink-faint">
          <span>opencode actions</span>
          <a href="https://github.com/eduardo191-star/opencode-actions" target="_blank" rel="noreferrer" className="hover:text-ink">
            source ↗
          </a>
          <span className="ml-auto">Runs execute in GitHub Actions; this page reads them.</span>
        </div>
      </footer>
    </div>
  )
}

function TopBar({ login, avatarUrl, name }: { login: string; avatarUrl: string | null; name: string | null }) {
  const { data } = useQuery({ queryKey: ["repos"], queryFn: listRepos, staleTime: 120_000 })
  const repos = (data?.repos ?? []).filter((repo) => repo.canConfigure)

  return (
    <header className="sticky top-0 z-10 border-b border-line bg-surface/90 backdrop-blur">
      <div className="mx-auto flex max-w-6xl items-center gap-1 px-4 py-2.5">
        <NavLink to="/" end className={navClass}>
          overview
        </NavLink>
        <NavLink to="/runs" className={navClass}>
          runs
        </NavLink>
        <NavLink to="/launch" className={navClass}>
          launch
        </NavLink>
        <NavLink to="/config" className={navClass}>
          config
        </NavLink>

        {repos.length > 0 && (
          <details className="relative ml-2">
            <summary className="cursor-pointer list-none rounded-md px-2 py-1 text-xs text-ink-dim hover:text-ink">repositories ▾</summary>
            <div className="absolute left-0 top-full z-20 mt-1 w-72 overflow-hidden rounded-lg border border-line bg-surface-raised shadow-xl">
              {repos.slice(0, 30).map((repo) => (
                <NavLink
                  key={repo.fullName}
                  to={`/r/${repo.fullName}`}
                  className="block truncate px-3 py-1.5 font-mono text-xs text-ink-dim hover:bg-surface-sunken hover:text-ink"
                >
                  {repo.fullName}
                </NavLink>
              ))}
            </div>
          </details>
        )}

        <div className="ml-auto flex items-center gap-2">
          {avatarUrl && <img src={avatarUrl} alt="" width={22} height={22} className="rounded-full" loading="lazy" />}
          <span className="hidden text-xs text-ink-dim sm:inline" title={login}>
            {name ?? login}
          </span>
          <button
            type="button"
            onClick={async () => {
              await auth.logout()
              window.location.href = "/"
            }}
            className="text-xs text-ink-faint hover:text-ink"
          >
            sign out
          </button>
        </div>
      </div>
    </header>
  )
}

function navClass({ isActive }: { isActive: boolean }) {
  return `rounded-md px-2.5 py-1 text-xs transition-colors ${isActive ? "bg-accent-soft text-ink" : "text-ink-dim hover:text-ink"}`
}

/**
 * The sign-in page.
 *
 * It says what the app will ask for before the click, because a GitHub consent
 * screen that appears without warning is where people stop. `read:user` is the
 * only scope the login requests — the writing is done by the app's own
 * installation token, not by the person's.
 */
function SignIn({ error }: { error: string | null }) {
  return (
    <div className="flex h-full items-center justify-center px-4">
      <div className="w-full max-w-sm rounded-xl border border-line bg-surface-raised p-6">
        <h1 className="text-base font-semibold">opencode actions</h1>
        <p className="mt-1 text-xs text-ink-faint">Runs, traces and configuration for the bot.</p>

        {error && (
          <p className="mt-4 rounded-md border border-bad/30 bg-bad/5 px-3 py-2 text-xs text-bad">
            {error === "state"
              ? "The sign-in link expired or came from another browser. Try again."
              : error === "profile"
                ? "GitHub answered without a profile. Check that the app is not restricted."
                : `GitHub refused: ${error}`}
          </p>
        )}

        <a
          href={auth.loginUrl}
          className="mt-5 flex items-center justify-center gap-2 rounded-md border border-line bg-surface px-4 py-2.5 text-sm font-medium text-ink transition-colors hover:border-ink-faint"
        >
          <GitHubMark />
          Sign in with GitHub
        </a>

        <ul className="mt-5 flex flex-col gap-1.5 text-[11px] leading-snug text-ink-faint">
          <li>Reads your profile and the list of repositories you can see.</li>
          <li>You can only change repositories you have write access to.</li>
          <li>The bot's own writes use its app installation, not your account.</li>
        </ul>
      </div>
    </div>
  )
}

function GitHubMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  )
}
