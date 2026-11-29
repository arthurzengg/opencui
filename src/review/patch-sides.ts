import type { TurnFileDiff } from "../backend/turn-diff"

/** A file's text before and after a turn. `null` is a file that did not exist. */
export type PatchSides = { before: string | null; after: string | null }

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/**
 * Rebuilds both sides of a file from a patch that carries the whole file as
 * context, which is what both server lines send for a turn's diff (#809).
 *
 * Answers undefined for anything that cannot stand for the whole file: no
 * hunk (a binary file's patch is empty), more than one hunk, a hunk that does
 * not start at the top, or line counts that disagree with its header. Whether
 * the hunk reaches the end of the file cannot be told from the patch; the
 * caller settles that by comparing `after` with the file itself.
 */
export function patchSides(file: Pick<TurnFileDiff, "patch" | "status">): PatchSides | undefined {
  const lines = file.patch.split("\n")
  const at = lines.findIndex((line) => HUNK.test(line))
  if (at < 0) return undefined
  const header = HUNK.exec(lines[at]!)!
  const oldCount = header[2] === undefined ? 1 : Number(header[2])
  const newCount = header[4] === undefined ? 1 : Number(header[4])
  // A side with lines starts at 1; an empty side is written as 0.
  if (Number(header[1]) > 1 || Number(header[3]) > 1) return undefined

  const before: string[] = []
  const after: string[] = []
  // A final line with no newline is marked on the line that follows it.
  let beforeOpen = false
  let afterOpen = false
  let last: "-" | "+" | " " | undefined
  let index = at + 1
  for (; index < lines.length; index++) {
    const line = lines[index]!
    const mark = line[0]
    if (mark === "\\") {
      if (last === "-" || last === " ") beforeOpen = true
      if (last === "+" || last === " ") afterOpen = true
      continue
    }
    if (before.length === oldCount && after.length === newCount) break
    if (mark === "-") before.push(line.slice(1))
    else if (mark === "+") after.push(line.slice(1))
    // Some writers drop the space that marks an empty context line.
    else if (mark === " " || line === "") {
      before.push(line.slice(1))
      after.push(line.slice(1))
    } else return undefined
    last = mark === "-" || mark === "+" ? mark : " "
  }
  if (before.length !== oldCount || after.length !== newCount) return undefined
  // Whatever follows the one hunk must be the patch's own final newline.
  if (lines.slice(index).some((line) => line !== "")) return undefined

  const text = (side: string[], open: boolean) => (side.length ? side.join("\n") + (open ? "" : "\n") : "")
  if (file.status === "added" && oldCount !== 0) return undefined
  if (file.status === "deleted" && newCount !== 0) return undefined
  return {
    before: file.status === "added" ? null : text(before, beforeOpen),
    after: file.status === "deleted" ? null : text(after, afterOpen),
  }
}
