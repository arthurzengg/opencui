import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { patchSides } from "../../src/review/patch-sides"
import { countChanges } from "../../src/review/line-diff"
import type { TurnFileDiff } from "../../src/backend/types"

// Each fixture is what a scratch server answered for two scripted turns, next
// to the files as they were before and after: "edits" (two edits to one file,
// a new file, an overwrite, a shell command that changes one file and deletes
// another) and "exact" (line endings, final newlines, empty and binary files).
type Recorded = { turns: Record<string, { before: Record<string, { text: string } | null>; after: Record<string, { text: string } | null>; diff: TurnFileDiff[] }> }
const load = (name: string) => JSON.parse(readFileSync(new URL(`./recorded/${name}`, import.meta.url), "utf8")) as Recorded
const servers = { "1.19.6": load("v1-turn-diff.json"), "2.4.1": load("v2-turn-diff.json") }

describe("a turn's patch as the file before and after (#809)", () => {
  for (const [version, recorded] of Object.entries(servers)) {
    for (const [name, turn] of Object.entries(recorded.turns)) {
      it(`rebuilds every text file of the ${name} turn exactly (${version})`, () => {
        const rebuilt = turn.diff.filter((file) => file.patch !== "")
        expect(rebuilt.length).toBeGreaterThan(3)
        for (const file of rebuilt) {
          expect(patchSides(file), file.file).toEqual({
            before: turn.before[file.file]?.text ?? null,
            after: turn.after[file.file]?.text ?? null,
          })
        }
      })

      it(`counts the lines the server counts in the ${name} turn (${version})`, () => {
        for (const file of turn.diff.filter((entry) => entry.patch !== "")) {
          const sides = patchSides(file)!
          expect(countChanges(sides.before, sides.after), file.file).toMatchObject({ additions: file.additions, deletions: file.deletions })
        }
      })
    }

    // A binary file's patch is empty on both server lines.
    it(`has nothing to say about a binary file (${version})`, () => {
      const binary = recorded.turns.exact!.diff.find((file) => file.file === "exact/blob.bin")!
      expect(binary.patch).toBe("")
      expect(patchSides(binary)).toBeUndefined()
    })
  }

  // Undo writes the before side back, so a patch that is not the whole file
  // must never be taken for one.
  describe("a patch that does not carry the whole file", () => {
    const whole = servers["2.4.1"].turns.edits!.diff.find((file) => file.file === "src/sample.ts")!

    it("is refused when its hunk does not start at the top", () => {
      expect(patchSides({ ...whole, patch: whole.patch.replace("@@ -1,24 +1,23 @@", "@@ -3,24 +3,23 @@") })).toBeUndefined()
    })

    it("is refused when it has a second hunk", () => {
      expect(patchSides({ ...whole, patch: `${whole.patch}@@ -40,1 +39,1 @@\n-x\n+y\n` })).toBeUndefined()
    })

    it("is refused when its lines disagree with its header", () => {
      expect(patchSides({ ...whole, patch: whole.patch.replace("@@ -1,24 +1,23 @@", "@@ -1,25 +1,23 @@") })).toBeUndefined()
    })
  })
})
