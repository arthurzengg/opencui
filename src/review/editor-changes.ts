import { diffLines, splitLines, type Hunk } from "./line-diff"

/**
 * One change under review as an editor shows it, in document lines. A change
 * that only removed text covers no line: `line` is then the one the removed
 * text sat above. A file the agent created is one change, marked `created`.
 */
export type EditorChange = { line: number; count: number; removed: string; created?: true }

/** The changes that turn the before-copy into `text`, top to bottom. `null` is a file that did not exist. */
export function editorChanges(before: string | null, text: string): EditorChange[] {
  const lines = splitLines(text)
  if (before === null) return lines.length ? [{ line: 0, count: lines.length, removed: "", created: true }] : []
  const old = splitLines(before)
  return diffLines(old, lines).map((hunk) => ({
    line: hunk.afterStart,
    count: hunk.afterCount,
    removed: old.slice(hunk.beforeStart, hunk.beforeStart + hunk.beforeCount).join(""),
  }))
}

/** The change a document line belongs to; a removal belongs to the line it sat above. */
export function changeAtLine(changes: readonly EditorChange[], line: number): EditorChange | undefined {
  return changes.find((change) => (change.count ? line >= change.line && line < change.line + change.count : line === change.line))
}

/**
 * Where to go from a line: the change after (or before) the one the line
 * belongs to, or the nearest one that way when it belongs to none. Undefined
 * past the last (or first) change.
 */
export function neighbourChange(changes: readonly EditorChange[], line: number, direction: 1 | -1): EditorChange | undefined {
  const here = changeAtLine(changes, line)
  if (here) return changes[changes.indexOf(here) + direction]
  return direction > 0 ? changes.find((change) => change.line > line) : changes.findLast((change) => change.line < line)
}

/**
 * The hunk a drawn change stands for, when the two texts still hold it where
 * it was drawn. A change is acted on a moment after it was drawn, and one
 * that has moved or changed since is not taken for another.
 */
export function hunkOf(before: string[], after: string[], drawn: EditorChange): Hunk | undefined {
  return diffLines(before, after).find(
    (hunk) =>
      hunk.afterStart === drawn.line &&
      hunk.afterCount === drawn.count &&
      before.slice(hunk.beforeStart, hunk.beforeStart + hunk.beforeCount).join("") === drawn.removed,
  )
}

/**
 * Removed text as a hover shows it: the first `limit` lines without their
 * line ends, and how many were left out.
 */
export function removedPreview(removed: string, limit: number): { text: string; lines: number; more: number } {
  const lines = splitLines(removed).map((line) => line.replace(/\r?\n$/, ""))
  return { text: lines.slice(0, limit).join("\n"), lines: lines.length, more: Math.max(0, lines.length - limit) }
}
