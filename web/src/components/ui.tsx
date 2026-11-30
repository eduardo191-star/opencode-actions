/**
 * The small pieces every view needs, kept together so a status colour means one
 * thing in the whole app.
 */

import type { RunStatus, RunTrigger } from "@shared/protocol"

const STATUS_STYLE: Record<RunStatus, { dot: string; text: string; label: string }> = {
  queued: { dot: "bg-ink-faint", text: "text-ink-dim", label: "queued" },
  running: { dot: "bg-live live-dot", text: "text-live", label: "running" },
  succeeded: { dot: "bg-ok", text: "text-ok", label: "succeeded" },
  failed: { dot: "bg-bad", text: "text-bad", label: "failed" },
  cancelled: { dot: "bg-warn", text: "text-warn", label: "cancelled" },
}

export function Status({ status }: { status: RunStatus }) {
  const style = STATUS_STYLE[status] ?? STATUS_STYLE.queued
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${style.text}`}>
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
  return <span className="text-xs text-ink-faint">{TRIGGER_LABEL[trigger] ?? trigger}</span>
}

/** A label and a value, for the header of a run. */
export function Metric({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[10px] uppercase tracking-wider text-ink-faint">{label}</span>
      <span className={`text-sm text-ink ${mono ? "font-mono" : ""}`}>{value}</span>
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
}: {
  children: React.ReactNode
  onClick?: () => void
  variant?: "default" | "primary" | "danger" | "ghost"
  disabled?: boolean
  busy?: boolean
  type?: "button" | "submit"
}) {
  const styles: Record<string, string> = {
    default: "border border-line bg-surface-raised text-ink hover:border-ink-faint",
    primary: "border border-accent bg-accent-soft text-ink hover:brightness-125",
    danger: "border border-bad/40 text-bad hover:bg-bad/10",
    ghost: "text-ink-dim hover:text-ink",
  }
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled || busy}
      className={`inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${styles[variant]}`}
    >
      {busy && <span className="h-3 w-3 animate-spin rounded-full border border-current border-t-transparent" aria-hidden="true" />}
      {children}
    </button>
  )
}
