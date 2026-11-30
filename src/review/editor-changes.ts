import { diffLines, splitLines } from "./line-diff"

/**
 * One change under review as an editor shows it, in document lines. A change
 * that only removed text covers no line: `line` is then the one the removed
 * text sat above.
 */
export type EditorChange = { line: number; count: number; removed: string }

/** The changes that turn the before-copy into `text`, top to bottom. `null` is a file that did not exist. */
export function editorChanges(before: string | null, text: string): EditorChange[] {
  const lines = splitLines(text)
  if (before === null) return lines.length ? [{ line: 0, count: lines.length, removed: "" }] : []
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
 * Removed text as a hover shows it: the first `limit` lines without their
 * line ends, and how many were left out.
 */
export function removedPreview(removed: string, limit: number): { text: string; lines: number; more: number } {
  const lines = splitLines(removed).map((line) => line.replace(/\r?\n$/, ""))
  return { text: lines.slice(0, limit).join("\n"), lines: lines.length, more: Math.max(0, lines.length - limit) }
}
