import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { changeAtLine, editorChanges, hunkOf, neighbourChange, removedPreview } from "../../src/review/editor-changes"
import { splitLines } from "../../src/review/line-diff"
import { patchSides } from "../../src/review/patch-sides"
import type { TurnFileDiff } from "../../src/backend/types"

// The recorded edits turn (see review-patch-sides.test.ts): in src/sample.ts
// one line became two near the middle and two lines went near the end.
const recorded = JSON.parse(readFileSync(new URL("./recorded/v2-turn-diff.json", import.meta.url), "utf8")) as { turns: Record<string, { diff: TurnFileDiff[] }> }
const sides = (path: string) => patchSides(recorded.turns.edits!.diff.find((file) => file.file === path)!)! as { before: string | null; after: string }

describe("a file's pending changes as an editor shows them (#811)", () => {
  const sample = sides("src/sample.ts")
  const changes = editorChanges(sample.before, sample.after)

  it("gives each change its document lines and the text it removed", () => {
    expect(changes).toEqual([
      { line: 9, count: 2, removed: "    const total = items.length\n" },
      { line: 18, count: 0, removed: "  // trailing helper\n  noop()\n" },
    ])
  })

  it("covers every line of a file the agent created", () => {
    const created = sides("created.txt")
    expect(editorChanges(created.before, created.after)).toEqual([{ line: 0, count: 3, removed: "", created: true }])
  })

  it("finds the change under a line, a removal under the line it sat above", () => {
    expect(changeAtLine(changes, 10)).toBe(changes[0])
    expect(changeAtLine(changes, 11)).toBeUndefined()
    expect(changeAtLine(changes, 18)).toBe(changes[1])
    expect(changeAtLine(changes, 17)).toBeUndefined()
  })

  // Next and previous change (#816). The changes sit at lines 9 to 10 and above line 18.
  it("steps to the change after or before the one a line is in, or the nearest that way", () => {
    expect(neighbourChange(changes, 0, 1)).toBe(changes[0])
    // From inside a change the step is to the next one, not to its own start.
    expect(neighbourChange(changes, 10, 1)).toBe(changes[1])
    expect(neighbourChange(changes, 10, -1)).toBeUndefined()
    expect(neighbourChange(changes, 14, -1)).toBe(changes[0])
    expect(neighbourChange(changes, 18, -1)).toBe(changes[0])
    expect(neighbourChange(changes, 18, 1)).toBeUndefined()
    expect(neighbourChange(changes, 23, -1)).toBe(changes[1])
  })

  it("cuts a long removal and counts what it left out", () => {
    expect(removedPreview("one\r\ntwo\r\nthree\n", 2)).toEqual({ text: "one\ntwo", lines: 3, more: 1 })
    expect(removedPreview("last line, no newline", 30)).toEqual({ text: "last line, no newline", lines: 1, more: 0 })
  })

  // A row is clicked a moment after it was drawn (#814).
  it("finds the hunk a drawn change stands for, and none once the text has moved on", () => {
    const before = splitLines(sample.before!)
    const after = splitLines(sample.after)
    expect(hunkOf(before, after, changes[0]!)).toEqual({ beforeStart: 9, beforeCount: 1, afterStart: 9, afterCount: 2 })
    expect(hunkOf(before, after, changes[1]!)).toEqual({ beforeStart: 17, beforeCount: 2, afterStart: 18, afterCount: 0 })
    // A line typed above: what was drawn points one line too high.
    expect(hunkOf(["// typed\n", ...before], ["// typed\n", ...after], changes[1]!)).toBeUndefined()
    expect(hunkOf(before, after, { ...changes[0]!, removed: "something else\n" })).toBeUndefined()
    expect(hunkOf(before, after, { ...changes[0]!, count: 3 })).toBeUndefined()
  })
})
