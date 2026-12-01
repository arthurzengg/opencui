import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { changeAtLine, editorChanges, removedPreview } from "../../src/review/editor-changes"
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
    expect(editorChanges(created.before, created.after)).toEqual([{ line: 0, count: 3, removed: "" }])
  })

  it("finds the change under a line, a removal under the line it sat above", () => {
    expect(changeAtLine(changes, 10)).toBe(changes[0])
    expect(changeAtLine(changes, 11)).toBeUndefined()
    expect(changeAtLine(changes, 18)).toBe(changes[1])
    expect(changeAtLine(changes, 17)).toBeUndefined()
  })

  it("cuts a long removal and counts what it left out", () => {
    expect(removedPreview("one\r\ntwo\r\nthree\n", 2)).toEqual({ text: "one\ntwo", lines: 3, more: 1 })
    expect(removedPreview("last line, no newline", 30)).toEqual({ text: "last line, no newline", lines: 1, more: 0 })
  })
})
