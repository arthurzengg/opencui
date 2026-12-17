import { useEffect, useState, type ReactNode } from "react"
import type { SessionRetryInfo } from "../protocol"

/** Whole seconds until `next`, re-evaluated once a second while mounted. */
function useCountdown(next: number): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    const handle = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(handle)
  }, [next])
  return Math.max(0, Math.ceil((next - now) / 1000))
}

/** A wait as a person would say it: "9s", "4m 05s", "2h 00m". */
export function waitText(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const pad = (n: number) => String(n).padStart(2, "0")
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${pad(seconds % 60)}s`
  return `${Math.floor(seconds / 3600)}h ${pad(Math.floor((seconds % 3600) / 60))}m`
}

/**
 * The wait as a ring that empties, so time shows as passing without the
 * line's words moving. It is full when the wait is first seen: the server
 * says when the next try is, not when the wait began.
 */
function WaitRing({ next }: { next: number }) {
  const [span] = useState(() => Math.max(0, next - Date.now()))
  return (
    <svg className="turn-status-ring" viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
      <circle className="turn-status-ring-track" cx="7" cy="7" r="5" />
      <circle className="turn-status-ring-left" cx="7" cy="7" r="5" pathLength={1} style={{ animationDuration: `${span}ms` }} />
    </svg>
  )
}

/**
 * opencode is waiting to try a failed provider call again (#611). The line
 * stands where the thinking line stood and keeps its height for as long as
 * the wait lasts: the countdown has a place of its own, and the provider's
 * words sit under it.
 */
export function RetryLine({ retry, onOpenLink }: { retry: SessionRetryInfo; onOpenLink?: (url: string) => void }) {
  const seconds = useCountdown(retry.next)
  const action = retry.action
  // An account limit can say the same thing as the provider's error.
  const reason = action && action.message === retry.message ? "" : retry.message
  return (
    <div className="turn-status is-waiting" role="status">
      <div className="turn-status-row">
        <span className="turn-status-glyph">
          {seconds > 0 ? (
            <WaitRing key={retry.next} next={retry.next} />
          ) : (
            <span className="codicon codicon-loading codicon-modifier-spin" aria-hidden="true" />
          )}
        </span>
        <span className="turn-status-label">
          Retrying
          {/* Hidden from a screen reader: a status region is read out again on every tick. */}
          {seconds > 0 && (
            <span className="turn-status-time" aria-hidden="true">
              {" "}
              in {waitText(seconds)}
            </span>
          )}
        </span>
        <span className="turn-status-side turn-status-attempt">attempt {retry.attempt}</span>
      </div>
      {reason && (
        <div className="turn-status-detail" title={reason}>
          {reason}
        </div>
      )}
      {action && (
        <div className="turn-status-detail">
          {action.title}. {action.message}
        </div>
      )}
      {action?.link && (
        <a
          className="turn-status-link"
          href={action.link}
          onClick={(e) => {
            // The webview swallows same-tab navigations; the host opens it.
            e.preventDefault()
            e.stopPropagation()
            onOpenLink?.(action.link!)
          }}
        >
          {action.label.charAt(0).toUpperCase() + action.label.slice(1)}
          <span className="codicon codicon-link-external" aria-hidden="true" />
        </a>
      )}
    </div>
  )
}

/**
 * How a turn that did not finish ended: the user stopped it, or it failed.
 * One line under what was written: the word, the way on beside it, and what
 * the turn cost at the far end. A stop is the user's own act and stays
 * quiet; a failure carries the error colour on its word alone, so the
 * message under it reads as text at any length.
 */
export function EndLine({
  kind,
  detail,
  onRetry,
  side,
}: {
  kind: "stopped" | "failed"
  detail?: string
  onRetry?: () => void
  side?: ReactNode
}) {
  return (
    <div className={`turn-status is-${kind}`}>
      <div className="turn-status-row">
        <span className="turn-status-glyph">
          {kind === "stopped" ? (
            // The Stop button's own square.
            <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
              <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" fill="currentColor" />
            </svg>
          ) : (
            <span className="codicon codicon-error" aria-hidden="true" />
          )}
        </span>
        <span className="turn-status-label">{kind === "stopped" ? "Stopped" : "Failed"}</span>
        {onRetry && (
          <button type="button" className="turn-status-action" onClick={onRetry} title="Send the same prompt again">
            <span className="codicon codicon-refresh" aria-hidden="true" />
            Retry
          </button>
        )}
        {side && <span className="turn-status-side">{side}</span>}
      </div>
      {detail && <div className="turn-status-detail">{detail}</div>}
    </div>
  )
}
