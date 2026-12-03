/**
 * A run of lines that differs between two texts, as indexes into each text's
 * lines. Either count can be zero: a pure addition or a pure removal.
 */
export type Hunk = { beforeStart: number; beforeCount: number; afterStart: number; afterCount: number }

/** A replacement in a text, in the coordinates the text had before it. */
export type TextChange = { offset: number; length: number; text: string }

/**
 * Past this many differing lines the exact search costs more than it tells:
 * the differing middle becomes one hunk.
 */
const MAX_EDITS = 1500

/**
 * Lines with their newline kept, so joining them back is the text and a last
 * line that lost or gained its newline counts as changed, as a diff tool has
 * it.
 */
export function splitLines(text: string): string[] {
  const lines: string[] = []
  let from = 0
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", from)) {
    lines.push(text.slice(from, at + 1))
    from = at + 1
  }
  if (from < text.length) lines.push(text.slice(from))
  return lines
}

/** How far a block is tried from where the search left it. */
const MAX_SLIDE = 100

function indentation(line: string | undefined): number {
  if (line === undefined) return 0
  let width = 0
  while (line.charCodeAt(width) === 32 || line.charCodeAt(width) === 9) width++
  return width
}

/** How well a block may begin or end above line `at`: the less indented the lines on both sides, the better. */
function seam(lines: string[], at: number): number {
  return -(indentation(lines[at - 1]) + indentation(lines[at]))
}

/**
 * A block of added or removed lines whose first line repeats right after it
 * can sit at more than one place, and the search leaves it wherever it got
 * to: often with the brace that closes the block above, short of its own.
 * This puts each such block where VS Code's diff puts it, between the least
 * indented lines with the higher place winning a tie, so the review marks the
 * lines the editor's own change bars and diff view mark.
 */
function settle(before: string[], after: string[], hunks: Hunk[]): Hunk[] {
  for (let i = 0; i < hunks.length; i++) {
    const hunk = hunks[i]!
    if (hunk.beforeCount && hunk.afterCount) continue
    const previous = hunks[i - 1]
    const next = hunks[i + 1]
    const added = hunk.beforeCount === 0
    const [lines, other] = added ? [after, before] : [before, after]
    const start = added ? hunk.afterStart : hunk.beforeStart
    const end = start + (added ? hunk.afterCount : hunk.beforeCount)
    const otherAt = added ? hunk.beforeStart : hunk.afterStart
    // A shared line stays between two neighbours.
    const floor = (side: "before" | "after") => (previous ? previous[`${side}Start`] + previous[`${side}Count`] + 1 : 0)
    const ceiling = (side: "before" | "after") => (next ? next[`${side}Start`] - 1 : side === "before" ? before.length : after.length)
    const [min, otherMin] = added ? [floor("after"), floor("before")] : [floor("before"), floor("after")]
    const [max, otherMax] = added ? [ceiling("after"), ceiling("before")] : [ceiling("before"), ceiling("after")]
    let up = 0
    while (up < MAX_SLIDE && start - up - 1 >= min && otherAt - up - 1 >= otherMin && lines[start - up - 1] === lines[end - up - 1]) up++
    let down = 0
    while (down < MAX_SLIDE && end + down < max && otherAt + down < otherMax && lines[start + down] === lines[end + down]) down++
    let best = 0
    let bestScore = -Infinity
    for (let delta = -up; delta <= down; delta++) {
      const score = seam(other, otherAt + delta) + seam(lines, start + delta) + seam(lines, end + delta)
      if (score <= bestScore) continue
      bestScore = score
      best = delta
    }
    hunk.beforeStart += best
    hunk.afterStart += best
  }
  return hunks
}

/** The hunks that turn `before` into `after`, top to bottom. */
export function diffLines(before: string[], after: string[]): Hunk[] {
  let head = 0
  const limit = Math.min(before.length, after.length)
  while (head < limit && before[head] === after[head]) head++
  let tail = 0
  while (tail < limit - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++
  const n = before.length - head - tail
  const m = after.length - head - tail
  if (n === 0 && m === 0) return []
  const whole = [{ beforeStart: head, beforeCount: n, afterStart: head, afterCount: m }]
  if (n === 0 || m === 0) return settle(before, after, whole)
  const runs = commonRuns(before, after, head, n, m)
  if (!runs) return whole

  const hunks: Hunk[] = []
  let a = 0
  let b = 0
  for (const [ai, bi, length] of runs) {
    if (ai > a || bi > b) hunks.push({ beforeStart: head + a, beforeCount: ai - a, afterStart: head + b, afterCount: bi - b })
    a = ai + length
    b = bi + length
  }
  if (a < n || b < m) hunks.push({ beforeStart: head + a, beforeCount: n - a, afterStart: head + b, afterCount: m - b })
  return settle(before, after, hunks)
}

/**
 * Myers' shortest edit script over the middle of the two texts, answered as
 * the runs of lines they share: [index in before, index in after, length],
 * relative to `head`. Undefined when the texts differ by more than MAX_EDITS.
 */
function commonRuns(before: string[], after: string[], head: number, n: number, m: number): Array<[number, number, number]> | undefined {
  const max = Math.min(n + m, MAX_EDITS)
  const offset = max + 1
  const furthest = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  for (let d = 0; d <= max; d++) {
    trace.push(furthest.slice())
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && furthest[k - 1 + offset]! < furthest[k + 1 + offset]!)
      let x = down ? furthest[k + 1 + offset]! : furthest[k - 1 + offset]! + 1
      let y = x - k
      while (x < n && y < m && before[head + x] === after[head + y]) {
        x++
        y++
      }
      furthest[k + offset] = x
      if (x < n || y < m) continue

      // Walk the path back, one edit at a time, collecting the shared runs.
      const runs: Array<[number, number, number]> = []
      for (let step = d; step > 0; step--) {
        const seen = trace[step]!
        const diagonal = x - y
        const cameDown = diagonal === -step || (diagonal !== step && seen[diagonal - 1 + offset]! < seen[diagonal + 1 + offset]!)
        const from = cameDown ? diagonal + 1 : diagonal - 1
        const fromX = seen[from + offset]!
        const fromY = fromX - from
        const startX = cameDown ? fromX : fromX + 1
        const startY = cameDown ? fromY + 1 : fromY
        if (x > startX) runs.push([startX, startY, x - startX])
        x = fromX
        y = fromY
      }
      if (x > 0) runs.push([0, 0, x])
      return runs.reverse()
    }
  }
  return undefined
}

/**
 * Lines added and removed, as the servers count them, and how many separate
 * changes they make up. `null` is a file that does not exist; creating or
 * deleting a file is one change.
 */
export function countChanges(before: string | null, after: string | null): { additions: number; deletions: number; changes: number } {
  if (before === null || after === null) {
    return {
      additions: after === null ? 0 : splitLines(after).length,
      deletions: before === null ? 0 : splitLines(before).length,
      changes: before === after ? 0 : 1,
    }
  }
  const hunks = diffLines(splitLines(before), splitLines(after))
  let additions = 0
  let deletions = 0
  for (const hunk of hunks) {
    additions += hunk.afterCount
    deletions += hunk.beforeCount
  }
  return { additions, deletions, changes: hunks.length }
}

/** Where each line starts, plus the end of the text. */
function lineStarts(lines: string[]): number[] {
  const starts = [0]
  for (const line of lines) starts.push(starts[starts.length - 1]! + line.length)
  return starts
}

/**
 * The replacements, in `after`'s coordinates, that turn `after` back into
 * `before`: one per hunk, so an editor keeps its place and its undo history
 * holds only what changed.
 */
export function revertChanges(before: string, after: string): TextChange[] {
  const beforeLines = splitLines(before)
  const afterLines = splitLines(after)
  const beforeStarts = lineStarts(beforeLines)
  const afterStarts = lineStarts(afterLines)
  return diffLines(beforeLines, afterLines).map((hunk) => {
    const offset = afterStarts[hunk.afterStart]!
    return {
      offset,
      length: afterStarts[hunk.afterStart + hunk.afterCount]! - offset,
      text: before.slice(beforeStarts[hunk.beforeStart]!, beforeStarts[hunk.beforeStart + hunk.beforeCount]!),
    }
  })
}

/** Applies replacements that all refer to the text as it was before any of them. */
export function applyChanges(text: string, changes: readonly TextChange[]): string {
  let out = text
  for (const change of [...changes].sort((a, b) => b.offset - a.offset)) {
    out = out.slice(0, change.offset) + change.text + out.slice(change.offset + change.length)
  }
  return out
}

/**
 * Carries a user's edits into the before-copy when they fall outside what the
 * agent changed, so they are neither listed as changes nor taken back by Undo.
 * An edit that touches a hunk stays out: it becomes part of that change.
 *
 * `changes` refer to `after` as it was before the edit. Answers the new
 * before-copy.
 */
export function mirrorChanges(before: string, after: string, changes: readonly TextChange[]): string {
  const beforeLines = splitLines(before)
  const afterLines = splitLines(after)
  const hunks = diffLines(beforeLines, afterLines)
  const beforeStarts = lineStarts(beforeLines)
  const afterStarts = lineStarts(afterLines)
  const open = afterLines.length > 0 && !after.endsWith("\n")
  const lineAt = (offset: number) => {
    let low = 0
    let high = afterLines.length
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (afterStarts[mid]! <= offset) low = mid
      else high = mid - 1
    }
    // The end of a text whose last line has no newline is still on that line.
    return low === afterLines.length && open ? low - 1 : low
  }
  const carried: TextChange[] = []
  for (const change of changes) {
    const first = lineAt(change.offset)
    const last = lineAt(change.offset + change.length)
    let shift = 0
    let touches = false
    for (const hunk of hunks) {
      const end = hunk.afterStart + hunk.afterCount
      // Removed lines sit between two lines of `after`; an edit touches them
      // only by reaching across that seam.
      if (hunk.afterCount === 0 ? first < hunk.afterStart && last >= hunk.afterStart : first < end && last >= hunk.afterStart) {
        touches = true
        break
      }
      if (end <= first) shift += hunk.afterCount - hunk.beforeCount
    }
    if (touches) continue
    const offset = beforeStarts[first - shift]! + (change.offset - afterStarts[first]!)
    // The lines an edit covers outside every hunk are the same on both sides;
    // anything else means the two texts are not what they are taken for.
    if (before.slice(offset, offset + change.length) !== after.slice(change.offset, change.offset + change.length)) continue
    carried.push({ offset, length: change.length, text: change.text })
  }
  return applyChanges(before, carried)
}

/**
 * The before-copy once `after` has become `now` by other hands than the
 * agent's: a revert, or an edit made out of the review's sight. What changed
 * outside the agent's changes is carried over, as `mirrorChanges` does for
 * typing. Lines put where the agent had only removed some belong to that
 * change here, so a removal that was taken back is not left standing.
 */
export function carryOver(before: string, after: string, now: string): string {
  const afterLines = splitLines(after)
  const nowLines = splitLines(now)
  let out = splitLines(before)
  const own = diffLines(out, afterLines)
  // Bottom up, so the lines above a change keep their numbers.
  for (const change of diffLines(afterLines, nowLines).reverse()) {
    const start = change.beforeStart
    const end = start + change.beforeCount
    let shift = 0
    let touches = false
    for (const hunk of own) {
      const hunkEnd = hunk.afterStart + hunk.afterCount
      if (hunk.afterCount === 0 ? start <= hunk.afterStart && end >= hunk.afterStart : start < hunkEnd && end >= hunk.afterStart) {
        touches = true
        break
      }
      if (hunkEnd <= start) shift += hunk.afterCount - hunk.beforeCount
    }
    if (touches) continue
    out = [...out.slice(0, start - shift), ...nowLines.slice(change.afterStart, change.afterStart + change.afterCount), ...out.slice(end - shift)]
  }
  return out.join("")
}
