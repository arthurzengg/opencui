import { useEffect, useMemo, useState, type KeyboardEvent, type MouseEvent } from "react"
import type { Message } from "../hooks/useChatState"
import type { ReviewChange, ReviewChangeActor, ReviewFile, ReviewHunkState } from "../protocol"
import {
  basename,
  isTextReviewChange,
  reviewKey,
  samePath,
  turnChanges,
} from "../review-extract"

type DiffHunk = {
  id: string
}

/**
 * Marks a row the host reviews against a before-copy (#809). Rows built from
 * tool results carry a message or call id here, never this.
 */
const HOST_REVIEWED = "before-copy"
const NO_FILES: ReviewFile[] = []
const NO_PATHS: string[] = []
const NO_CHANGES: ReviewChange[] = []
const UNDO_WAITS = "Undo is available when opencode finishes"

/**
 * A zero count is not drawn, a red "-0" reads as a change that is not there,
 * but it keeps its slot so the other count stays in its column (#746).
 */
function statClass(base: string, count: number): string {
  return count ? base : `${base} is-zero`
}

export function ReviewPanel({
  messages,
  reviewRevision,
  selectedPath,
  selectedKey,
  reviewedHunks,
  files = NO_FILES,
  tracked = NO_PATHS,
  undoWaits = false,
  autoKeep = false,
  onSelectPath,
  onOpenReviewChange,
  onReviewAllInChange,
  onReviewFile,
  onReviewAllFiles,
}: {
  messages: Message[]
  reviewRevision: number
  selectedPath?: string
  selectedKey?: number
  reviewedHunks: Record<string, ReviewHunkState>
  /** Pending files the host reviews against a before-copy. */
  files?: ReviewFile[]
  /** Every path the host holds a before-copy for; tool results for these are not listed. */
  tracked?: string[]
  /** A turn is running: Undo is shown but waits for its end (#814). The host refuses it too. */
  undoWaits?: boolean
  /** Changes are kept with no review (#872): tool results are not read for any to list. */
  autoKeep?: boolean
  onSelectPath?: (path: string) => void
  onOpenReviewChange?: (change: ReviewChange) => void
  onReviewAllInChange?: (source: string, path: string, action: ReviewHunkState) => void
  onReviewFile?: (path: string, action: ReviewHunkState) => void
  /** Every file the host reviews at once: it settles them in order, which a request a file cannot ask for (#822). */
  onReviewAllFiles?: (action: ReviewHunkState) => void
}) {
  // `messages` is a new array on every streamed delta, and extraction walks
  // every block of every message and splits every patch. Only the reducer
  // arms that can change the review set bump `reviewRevision`, so the memo
  // keys on that and reads `messages` as of the bump (#603).
  const changes = useMemo(() => (autoKeep ? NO_CHANGES : turnChanges(messages)), [reviewRevision, autoKeep])
  // The host's files come first: where it holds a before-copy it is the one
  // source for that path, and what tool results say about it is left out.
  const pendingChanges = useMemo(
    () => [
      ...files.map((file) => ({ change: { ...file, source: HOST_REVIEWED, patch: "" } satisfies ReviewChange })),
      ...changes.map((change) => ({ change, diff: splitDiff(change.patch) }))
        .filter(({ change, diff }) => (
          isTextReviewChange(change)
          && !tracked.some((path) => samePath(path, change.path))
          && diff.hunks.some((hunk) => !reviewedHunks[reviewKey(change, hunk.id)])
        )),
    ],
    [changes, reviewedHunks, files, tracked],
  )
  const [open, setOpen] = useState(true)
  const [internalSelectedPath, setInternalSelectedPath] = useState<string>()

  useEffect(() => {
    if (!selectedPath) return
    setInternalSelectedPath(selectedPath)
    setOpen(true)
  }, [selectedPath, selectedKey])

  if (!pendingChanges.length) return null

  const activePath = selectedPath ?? internalSelectedPath
  const selected = pendingChanges.find(({ change }) => samePath(change.path, activePath))?.change ?? pendingChanges[0].change
  const additions = pendingChanges.reduce((total, { change }) => total + change.additions, 0)
  const deletions = pendingChanges.reduce((total, { change }) => total + change.deletions, 0)
  const displayNames = disambiguatePaths(pendingChanges.map(({ change }) => change.path))
  const selectChange = (change: ReviewChange) => {
    setInternalSelectedPath(change.path)
    onSelectPath?.(change.path)
    onOpenReviewChange?.(change)
  }

  const isSingle = pendingChanges.length === 1
  const onlyChange = isSingle ? pendingChanges[0].change : undefined

  const review = (change: ReviewChange, action: ReviewHunkState) => {
    if (action === "rejected" && undoWaits) return
    if (change.source === HOST_REVIEWED) onReviewFile?.(change.path, action)
    else onReviewAllInChange?.(change.source, change.path, action)
  }
  const bulkAct = (action: ReviewHunkState) => {
    if (action === "rejected" && undoWaits) return
    onReviewAllFiles?.(action)
    for (const { change } of pendingChanges) if (change.source !== HOST_REVIEWED) review(change, action)
  }
  const stopHead = (event: MouseEvent | KeyboardEvent) => event.stopPropagation()
  // aria-disabled, not disabled: the button stays reachable and says why.
  const held = undoWaits || undefined
  const undoTitle = (title: string) => (undoWaits ? UNDO_WAITS : title)

  return (
    <div className={`review-panel ${open ? "" : "is-collapsed"}`}>
      <div className="review-head-row">
        <button
          className={`review-head${isSingle ? ` kind-${onlyChange!.kind}` : ""}`}
          onClick={() => (isSingle ? selectChange(onlyChange!) : setOpen(!open))}
          aria-expanded={isSingle ? undefined : open}
          title={isSingle ? actorTooltip(onlyChange!) : undefined}
        >
          {!isSingle && (
            <span className={`review-caret codicon codicon-chevron-right ${open ? "is-open" : ""}`} aria-hidden="true" />
          )}
          <span className="review-title">{isSingle ? "Review" : "Review changes"}</span>
          <span className="review-summary" title={onlyChange?.path}>
            {onlyChange ? (displayNames.get(onlyChange.path) ?? basename(onlyChange.path)) : `${pendingChanges.length} files`}
          </span>
          <span className={statClass("review-stat add", additions)}>+{additions}</span>
          <span className={statClass("review-stat del", deletions)}>-{deletions}</span>
        </button>
        <div className="review-bulk-actions">
          {isSingle ? (
            <>
              <button
                className="review-bulk-action accept"
                onClick={(event) => { stopHead(event); review(onlyChange!, "accepted") }}
                onKeyDown={stopHead}
                title="Keep all changes in this file"
                aria-label={`Keep changes in ${basename(onlyChange!.path)}`}
              >
                <span className="codicon codicon-check" aria-hidden="true" />
              </button>
              <button
                className="review-bulk-action reject"
                onClick={(event) => { stopHead(event); review(onlyChange!, "rejected") }}
                onKeyDown={stopHead}
                title={undoTitle("Undo all changes in this file")}
                aria-label={`Undo changes in ${basename(onlyChange!.path)}`}
                aria-disabled={held}
              >
                <span className="codicon codicon-discard" aria-hidden="true" />
              </button>
            </>
          ) : (
            <>
              <button
                className="review-bulk-action accept"
                onClick={(event) => { stopHead(event); bulkAct("accepted") }}
                onKeyDown={stopHead}
                title={`Keep changes in all ${pendingChanges.length} files`}
                aria-label="Keep all changes"
              >
                <span className="codicon codicon-check" aria-hidden="true" />
                <span className="review-bulk-label">Keep all</span>
              </button>
              <button
                className="review-bulk-action reject"
                onClick={(event) => { stopHead(event); bulkAct("rejected") }}
                onKeyDown={stopHead}
                title={undoTitle(`Undo changes in all ${pendingChanges.length} files`)}
                aria-label="Undo all changes"
                aria-disabled={held}
              >
                <span className="codicon codicon-discard" aria-hidden="true" />
                <span className="review-bulk-label">Undo all</span>
              </button>
            </>
          )}
        </div>
      </div>
      {!isSingle && (
        <div className="review-body-clip" aria-hidden={!open}>
          <div className="review-body">
            <div className="review-files">
              {pendingChanges.map(({ change }) => {
                const isSelected = change.source === selected.source && change.path === selected.path
                const stop = (event: MouseEvent | KeyboardEvent) => event.stopPropagation()
                const act = (action: ReviewHunkState) => review(change, action)
                return (
                  <div
                    key={`${change.source}:${change.path}`}
                    className={`review-file kind-${change.kind} ${isSelected ? "is-selected" : ""}`}
                    onClick={() => selectChange(change)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault()
                        selectChange(change)
                      }
                    }}
                    role="button"
                    tabIndex={0}
                    title={actorTooltip(change)}
                  >
                    <span className="review-file-kind" aria-label={kindLabel(change.kind)}>{kindLetter(change.kind)}</span>
                    <span className="review-file-name">{displayNames.get(change.path) ?? basename(change.path)}</span>
                    <span className="review-file-tail">
                      <span className="review-file-stats">
                        <span className={statClass("review-file-stat add", change.additions)}>+{change.additions}</span>
                        <span className={statClass("review-file-stat del", change.deletions)}>-{change.deletions}</span>
                      </span>
                      <span className="review-file-actions">
                        <button
                          className="review-file-action accept"
                          onClick={(event) => { stop(event); act("accepted") }}
                          onKeyDown={stop}
                          aria-label={`Keep changes in ${basename(change.path)}`}
                          title="Keep all changes in this file"
                        >
                          <span className="codicon codicon-check" aria-hidden="true" />
                        </button>
                        <button
                          className="review-file-action reject"
                          onClick={(event) => { stop(event); act("rejected") }}
                          onKeyDown={stop}
                          aria-label={`Undo changes in ${basename(change.path)}`}
                          title={undoTitle("Undo all changes in this file")}
                          aria-disabled={held}
                        >
                          <span className="codicon codicon-discard" aria-hidden="true" />
                        </button>
                      </span>
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// Mirrors VS Code's SCM badge letters so users familiar with the gutter can
// scan the review card without re-learning a separate convention.
function kindLetter(kind: ReviewChange["kind"]): string {
  switch (kind) {
    case "created": return "U"
    case "updated": return "M"
    case "deleted": return "D"
    case "moved": return "R"
  }
}

function kindLabel(kind: ReviewChange["kind"]): string {
  switch (kind) {
    case "created": return "Untracked"
    case "updated": return "Modified"
    case "deleted": return "Deleted"
    case "moved": return "Renamed"
  }
}

// The Review Card intentionally shows only the filename + stats per row;
// subagent attribution lives on the title tooltip so users can hover to see
// "Modified by: <subagent>" without the row sprouting an extra label.
function actorTooltip(change: ReviewChange): string {
  const subagents = (change.actors ?? [])
    .filter((actor) => actor.kind === "subagent")
    .map((actor) => actor.subagent || actor.sessionID || "subagent")
  if (!subagents.length) return change.path
  return `${change.path}\nModified by: ${subagents.join(", ")}`
}

export function disambiguatePaths(paths: string[]): Map<string, string> {
  const result = new Map<string, string>()
  const groups = new Map<string, string[]>()
  for (const path of paths) {
    const key = basename(path)
    const list = groups.get(key) ?? []
    list.push(path)
    groups.set(key, list)
  }
  for (const [, group] of groups) {
    if (group.length === 1) {
      result.set(group[0]!, basename(group[0]!))
      continue
    }
    for (const path of group) {
      result.set(path, shortestUniqueSuffix(path, group))
    }
  }
  return result
}

export function shortestUniqueSuffix(target: string, group: string[]): string {
  const targetSegs = target.split(/[\\/]/).filter(Boolean)
  for (let depth = 1; depth <= targetSegs.length; depth++) {
    const candidate = targetSegs.slice(-depth).join("/")
    const collides = group.some((other) => {
      if (other === target) return false
      const otherSegs = other.split(/[\\/]/).filter(Boolean)
      return otherSegs.slice(-depth).join("/") === candidate
    })
    if (!collides) return candidate
  }
  return target
}

export function splitDiff(patch: string): { hunks: DiffHunk[] } {
  const lines = patch.split("\n")
  const hunks: DiffHunk[] = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index] ?? ""
    if (!line.startsWith("@@")) {
      index += 1
      continue
    }

    const hunkHeader = line
    index += 1
    while (index < lines.length && !(lines[index] ?? "").startsWith("@@")) {
      index += 1
    }

    hunks.push({
      id: `${hunks.length}-${hunkHeader}`,
    })
  }

  if (!hunks.length && patch.trim()) {
    hunks.push({ id: "0-file" })
  }

  return { hunks }
}

// Re-export the shared helpers used by tests so existing import paths
// (`from "ReviewPanel"`) keep working.
export {
  basename,
  countDiff,
  isAbsolutePath,
  isTextReviewChange,
  normalizePath,
  patchKind,
  reviewKey,
  samePath,
  synthesizeCreatePatch,
  toolChanges,
  turnChanges,
} from "../review-extract"
export type { ReviewChangeActor }
