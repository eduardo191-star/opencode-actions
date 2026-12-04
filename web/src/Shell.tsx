/**
 * The frame: who is signed in, where you are, and what you can reach.
 *
 * The sign-in gate is here rather than in a route guard because there is exactly
 * one thing an unauthenticated visitor can do — sign in — and rendering a shell
 * around a login button is a worse answer than a page that is only the button.
 *
 * **Two navigations, one component.** The first version put six items in one row
 * at 12px, which on a 360px phone were clipped and unreachable. A bottom bar is
 * where a thumb already is, and it leaves the top for the one thing that matters
 * on this page: which run you are looking at.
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
      <div className="flex min-h-screen items-center justify-center">
        <span className="h-6 w-6 animate-spin rounded-full border-2 border-ink-faint border-t-transparent" aria-label="loading" />
      </div>
    )
  }

  if (!who?.viewer) return <SignIn error={error} />

  return (
    <div className="flex min-h-screen flex-col">
      <TopBar login={who.viewer.login} avatarUrl={who.viewer.avatarUrl} name={who.viewer.name} />

      {/* The bottom bar is fixed, so the content needs room to clear it. */}
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-5 pb-24 sm:px-6 sm:py-8 sm:pb-8">
        <Outlet />
      </main>

      <footer className="hidden border-t border-line px-4 py-4 sm:block">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-4 gap-y-2 text-sm text-ink-faint">
          <span className="font-medium text-ink-dim">opencode actions</span>
          <a href="https://github.com/eduardo191-star/opencode-actions" target="_blank" rel="noreferrer" className="hover:text-ink">
            source ↗
          </a>
          <span className="ml-auto">Runs execute in GitHub Actions; this page reads them.</span>
        </div>
      </footer>

      <BottomBar />
    </div>
  )
}

/** The four destinations, shared by both navigations so they cannot disagree. */
const NAV = [
  { to: "/", end: true, label: "Overview", icon: "◧" },
  { to: "/runs", end: false, label: "Runs", icon: "▤" },
  { to: "/launch", end: false, label: "Launch", icon: "▶" },
  { to: "/config", end: false, label: "Config", icon: "⚙" },
] as const

function TopBar({ login, avatarUrl, name }: { login: string; avatarUrl: string | null; name: string | null }) {
  const { data } = useQuery({ queryKey: ["repos"], queryFn: listRepos, staleTime: 120_000 })
  const repos = (data?.repos ?? []).filter((repo) => repo.canConfigure)

  return (
    <header className="sticky top-0 z-30 border-b border-line bg-surface/95 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-4 px-4 sm:px-6">
        <NavLink to="/" end className="flex shrink-0 items-center gap-2 text-base font-semibold tracking-tight">
          <BrandMark />
          <span className="inline">opencode</span>
        </NavLink>

        {/* Desktop only: on a phone these live in the bottom bar. */}
        <nav className="hidden items-center gap-1 sm:flex">
          {NAV.map((item) => (
            <NavLink key={item.to} to={item.to} end={item.end} className={navClass}>
              {item.label}
            </NavLink>
          ))}
        </nav>

        {repos.length > 0 && (
          <details className="group relative hidden sm:block">
            <summary className="cursor-pointer list-none rounded-md px-2.5 py-1.5 text-sm text-ink-dim transition-colors hover:bg-surface-raised hover:text-ink">
              Repositories
              <span className="ml-1 inline-block transition-transform group-open:rotate-180">▾</span>
            </summary>
            <div className="absolute left-0 top-full z-40 mt-1 max-h-96 w-80 overflow-y-auto rounded-lg border border-line bg-surface-raised py-1 shadow-2xl">
              {repos.map((repo) => (
                <NavLink
                  key={repo.fullName}
                  to={`/r/${repo.fullName}`}
                  onClick={(event) => {
                    const details = event.currentTarget.closest("details")
                    if (details) details.open = false
                  }}
                  className="block px-3 py-2 text-sm text-ink-dim transition-colors hover:bg-surface-sunken hover:text-ink"
                >
                  <span className="break-anywhere font-mono text-[13px]">{repo.fullName}</span>
                </NavLink>
              ))}
            </div>
          </details>
        )}

        <div className="ml-auto flex items-center gap-3">
          {avatarUrl && <img src={avatarUrl} alt="" width={26} height={26} className="rounded-full ring-1 ring-line" loading="lazy" />}
          <span className="hidden max-w-40 truncate text-sm text-ink-dim md:inline" title={login}>
            {name ?? login}
          </span>
          <button
            type="button"
            onClick={async () => {
              await auth.logout()
              window.location.href = "/"
            }}
            className="rounded-md px-2 py-1.5 text-sm text-ink-faint transition-colors hover:bg-surface-raised hover:text-ink"
          >
            Sign out
          </button>
        </div>
      </div>
    </header>
  )
}

/**
 * The phone navigation.
 *
 * `pb-[env(safe-area-inset-bottom)]` is not decoration: without it the last row
 * sits under the iOS home indicator and cannot be tapped.
 */
function BottomBar() {
  return (
    <nav className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur sm:hidden">
      <div className="grid grid-cols-4">
        {NAV.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.end}
            className={({ isActive }) =>
              `flex flex-col items-center gap-1 py-2.5 text-xs transition-colors ${
                isActive ? "text-accent" : "text-ink-faint"
              }`
            }
          >
            <span aria-hidden="true" className="text-base leading-none">
              {item.icon}
            </span>
            {item.label}
          </NavLink>
        ))}
      </div>
    </nav>
  )
}

function navClass({ isActive }: { isActive: boolean }) {
  return `rounded-md px-3 py-1.5 text-sm transition-colors ${
    isActive ? "bg-accent-soft font-medium text-ink" : "text-ink-dim hover:bg-surface-raised hover:text-ink"
  }`
}

function BrandMark() {
  return (
    <svg width="20" height="20" viewBox="0 0 32 32" aria-hidden="true" className="shrink-0">
      <rect width="32" height="32" rx="8" fill="var(--color-surface-raised)" />
      <path d="M9 21l5-10 4 6 5-6" stroke="var(--color-accent)" strokeWidth="2.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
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
    <div className="flex min-h-screen items-center justify-center px-4 py-10">
      <div className="w-full max-w-md">
        <div className="mb-6 flex items-center gap-3">
          <BrandMark />
          <div>
            <h1 className="text-xl font-semibold tracking-tight">opencode actions</h1>
            <p className="text-sm text-ink-faint">Runs, traces and configuration for the bot.</p>
          </div>
        </div>

        <div className="rounded-xl border border-line bg-surface-raised p-5 sm:p-6">
          {error && (
            <p className="mb-4 rounded-lg border border-bad/30 bg-bad/10 px-3 py-2.5 text-sm text-bad">
              {error === "state"
                ? "The sign-in link expired or came from another browser. Try again."
                : error === "profile"
                  ? "GitHub answered without a profile. Check that the app is not restricted."
                  : `GitHub refused: ${error}`}
            </p>
          )}

          <a
            href={auth.loginUrl}
            className="flex w-full items-center justify-center gap-2.5 rounded-lg border border-line bg-surface px-4 py-3 text-base font-medium transition-colors hover:border-ink-faint hover:bg-surface-sunken"
          >
            <GitHubMark />
            Sign in with GitHub
          </a>

          <ul className="mt-5 flex flex-col gap-2 border-t border-line pt-4 text-sm text-ink-faint">
            <li>Reads your profile and the repositories you can see.</li>
            <li>You can only change repositories you have write access to.</li>
            <li>The bot's own writes use its app installation, not your account.</li>
          </ul>
        </div>
      </div>
    </div>
  )
}

function GitHubMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  )
}
