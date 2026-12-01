/**
 * The small pieces every view needs, kept together so a status colour means one
 * thing in the whole app.
 *
 * Sizes are deliberate: a status is 13px, a value is 15px, a label is 12px and
 * may never be the only thing carrying meaning. The first version used 12px for
 * all three, which is why the page read as grey mush.
 */

import type { RunStatus, RunTrigger } from "@shared/protocol"

const STATUS_STYLE: Record<RunStatus, { dot: string; text: string; label: string }> = {
  queued: { dot: "bg-ink-faint", text: "text-ink-dim", label: "Queued" },
  running: { dot: "bg-live live-dot", text: "text-live", label: "Running" },
  succeeded: { dot: "bg-ok", text: "text-ok", label: "Succeeded" },
  failed: { dot: "bg-bad", text: "text-bad", label: "Failed" },
  cancelled: { dot: "bg-warn", text: "text-warn", label: "Cancelled" },
}

/**
 * A status as a pill rather than a bare dot and a word.
 *
 * The pill is what makes a list scannable: at a glance the eye finds the red row
 * without reading any of them.
 */
export function Status({ status, size = "default" }: { status: RunStatus; size?: "default" | "small" }) {
  const style = STATUS_STYLE[status] ?? STATUS_STYLE.queued
  const padding = size === "small" ? "px-2 py-0.5 text-xs" : "px-2.5 py-1 text-[13px]"
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border border-current/25 font-medium ${style.text} ${padding}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${style.dot}`} aria-hidden="true" />
      {style.label}
    </span>
  )
}

/**
 * The trigger, as a word rather than GitHub's event name.
 *
 * `pull_request_review_comment` is accurate and unreadable in a table; "review
 * comment" is what a person calls it.
 */
const TRIGGER_LABEL: Record<RunTrigger, string> = {
  issue: "issue",
  pull_request: "pull request",
  issue_comment: "comment",
  pull_request_review_comment: "review comment",
  push: "push",
  workflow_run: "workflow",
  manual: "manual",
}

export function Trigger({ trigger }: { trigger: RunTrigger }) {
  return <span className="text-sm text-ink-faint">{TRIGGER_LABEL[trigger] ?? trigger}</span>
}

/** A label and a value, for the header of a run. */
export function Metric({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-xs font-medium uppercase tracking-wide text-ink-faint">{label}</span>
      <span className={`break-anywhere text-[15px] text-ink ${mono ? "font-mono text-[13px]" : ""}`}>{value}</span>
    </div>
  )
}

/** Relative time, which is what a list of runs wants. Absolute on hover. */
export function when(iso: string): string {
  // SQLite writes `YYYY-MM-DD HH:MM:SS` in UTC without a zone marker; parsed as
  // local time it would be hours off. Append the `Z` it omitted.
  const normalized = iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`
  const then = new Date(normalized).getTime()
  if (Number.isNaN(then)) return iso

  const seconds = Math.round((Date.now() - then) / 1000)
  if (seconds < 60) return `${Math.max(seconds, 0)}s ago`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`
  return `${Math.round(seconds / 86_400)}d ago`
}

export function absolute(iso: string): string {
  const normalized = iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`
  const date = new Date(normalized)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString()
}

/** A button that looks like the app, with a disabled and a busy state. */
export function Button({
  children,
  onClick,
  variant = "default",
  disabled,
  busy,
  type = "button",
  className = "",
}: {
  children: React.ReactNode
  onClick?: () => void
  variant?: "default" | "primary" | "danger" | "ghost"
  disabled?: boolean
  busy?: boolean
  type?: "button" | "submit"
  className?: string
}) {
  const styles: Record<string, string> = {
    default: "border border-line bg-surface-raised text-ink hover:border-ink-faint hover:bg-surface-sunken",
    primary: "border border-accent/50 bg-accent-soft font-medium text-ink hover:border-accent",
    danger: "border border-bad/40 text-bad hover:bg-bad/10",
    ghost: "text-ink-dim hover:bg-surface-raised hover:text-ink",
  }
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled || busy}
      className={`inline-flex items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${styles[variant]} ${className}`}
    >
      {busy && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true" />}
      {children}
    </button>
  )
}

/** A card, so every panel has the same border, radius and padding. */
export function Card({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <div className={`rounded-xl border border-line bg-surface-raised ${className}`}>{children}</div>
}

/** The heading of a page, with an optional count or action on the right. */
export function PageHeader({ title, subtitle, action }: { title: React.ReactNode; subtitle?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h1 className="break-anywhere text-xl font-semibold tracking-tight sm:text-2xl">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-ink-faint">{subtitle}</p>}
      </div>
      {action}
    </header>
  )
}

/** An empty state that explains what would fill it. */
export function Empty({ title, hint }: { title: string; hint?: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-dashed border-line px-6 py-12 text-center">
      <p className="text-[15px] text-ink-dim">{title}</p>
      {hint && <p className="mx-auto mt-2 max-w-md text-sm text-ink-faint">{hint}</p>}
    </div>
  )
}
