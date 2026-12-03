import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { applyChanges, carryOver, countChanges, diffLines, mirrorChanges, revertChanges, splitLines } from "../../src/review/line-diff"
import { patchSides } from "../../src/review/patch-sides"
import type { TurnFileDiff } from "../../src/backend/types"

/** Deterministic, so a failure names the same case on every run. */
function random(seed: number) {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296
    return state / 4294967296
  }
}

function sampleText(next: () => number, lines: number): string {
  const body = Array.from({ length: lines }, () => "abcde"[Math.floor(next() * 5)]).join("\n")
  return lines > 0 && next() < 0.7 ? `${body}\n` : body
}

function longestCommon(a: string[], b: string[]): number {
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
  }
  return table[0]![0]!
}

// `src/sample.ts` of the recorded edits turn: two lines replaced by three near
// the middle, and two lines removed near the end.
const recorded = JSON.parse(readFileSync(new URL("./recorded/v2-turn-diff.json", import.meta.url), "utf8")) as { turns: Record<string, { diff: TurnFileDiff[] }> }
const sample = patchSides(recorded.turns.edits!.diff.find((file) => file.file === "src/sample.ts")!)! as { before: string; after: string }

describe("the line diff behind review (#809)", () => {
  it("finds the fewest changed lines, and its undo edits restore the text exactly", () => {
    const next = random(7)
    for (let round = 0; round < 400; round++) {
      const before = sampleText(next, Math.floor(next() * 14))
      const after = sampleText(next, Math.floor(next() * 14))
      const a = splitLines(before)
      const b = splitLines(after)
      const changed = diffLines(a, b).reduce((total, hunk) => total + hunk.beforeCount + hunk.afterCount, 0)
      expect(changed, `${JSON.stringify(before)} -> ${JSON.stringify(after)}`).toBe(a.length + b.length - 2 * longestCommon(a, b))
      expect(applyChanges(after, revertChanges(before, after))).toBe(before)
    }
  })

  // Two files with nothing in common would cost the exact search millions of
  // steps; the differing middle is one change instead.
  it("gives up on an exact answer for texts that barely overlap, and still restores them", () => {
    const before = `top\n${Array.from({ length: 2000 }, (_, i) => `old ${i}`).join("\n")}\nbottom\n`
    const after = `top\n${Array.from({ length: 2000 }, (_, i) => `new ${i}`).join("\n")}\nbottom\n`
    expect(diffLines(splitLines(before), splitLines(after))).toEqual([{ beforeStart: 1, beforeCount: 2000, afterStart: 1, afterCount: 2000 }])
    expect(applyChanges(after, revertChanges(before, after))).toBe(before)
  })
})

// A block whose first line repeats right after it can sit at more than one
// place. Each pair here was shown in a real VS Code window with the earlier
// text committed, and the lines its own change bars marked were read from the
// page.
describe("where an added or removed block sits (#811)", () => {
  type Case = { before: string; after: string; changed: number[]; deletedAfter: number[] }
  const bars = JSON.parse(readFileSync(new URL("./recorded/vscode-change-bars.json", import.meta.url), "utf8")) as { cases: Record<string, Case> }

  it("marks the lines VS Code's own change bars mark", () => {
    for (const [name, pair] of Object.entries(bars.cases)) {
      const hunks = diffLines(splitLines(pair.before), splitLines(pair.after))
      expect(
        {
          changed: hunks.flatMap((hunk) => Array.from({ length: hunk.afterCount }, (_, i) => hunk.afterStart + i + 1)),
          // VS Code marks a removal on the line above it, counted from one.
          deletedAfter: hunks.filter((hunk) => hunk.afterCount === 0).map((hunk) => hunk.afterStart),
        },
        name,
      ).toEqual({ changed: pair.changed, deletedAfter: pair.deletedAfter })
      expect(applyChanges(pair.after, revertChanges(pair.before, pair.after)), name).toBe(pair.before)
    }
  })
})

// The count the status bar shows (#816).
describe("how many separate changes two texts differ by", () => {
  it("counts each run of changed lines once, and a created or deleted file as one", () => {
    expect(countChanges(sample.before, sample.after)).toEqual({ additions: 2, deletions: 3, changes: 2 })
    expect(countChanges(null, "one\ntwo\n")).toEqual({ additions: 2, deletions: 0, changes: 1 })
    expect(countChanges("one\n", null)).toEqual({ additions: 0, deletions: 1, changes: 1 })
    expect(countChanges(sample.after, sample.after).changes).toBe(0)
  })
})

describe("carrying a user's edit into the before-copy (#809)", () => {
  const edit = (find: string, text: string, length = 0) => ({ offset: sample.after.indexOf(find), length, text })
  const settle = (change: { offset: number; length: number; text: string }) => ({
    before: mirrorChanges(sample.before, sample.after, [change]),
    after: applyChanges(sample.after, [change]),
  })

  it("carries an edit above the agent's changes, which then is no change at all", () => {
    const now = settle({ offset: 0, length: 0, text: "// mine\n" })
    expect(now.before).toBe(`// mine\n${sample.before}`)
    expect(countChanges(now.before, now.after)).toEqual(countChanges(sample.before, sample.after))
  })

  it("carries an edit below them to where those lines sit in the before-copy", () => {
    const now = settle(edit("console.log(value)", "console.info(value)", "console.log(value)".length))
    expect(now.before).toBe(sample.before.replace("console.log(value)", "console.info(value)"))
    expect(countChanges(now.before, now.after)).toEqual(countChanges(sample.before, sample.after))
  })

  it("leaves an edit inside a change out, so Undo takes it back with the change", () => {
    expect(settle(edit("log(total)", "log(total, 1)", "log(total)".length)).before).toBe(sample.before)
  })

  it("leaves out an edit that joins a line to a changed one", () => {
    const newline = sample.after.indexOf("const items = this.items") + "const items = this.items".length
    expect(sample.after[newline]).toBe("\n")
    expect(settle({ offset: newline, length: 1, text: " " }).before).toBe(sample.before)
  })

  // The removed lines sat between the blank line under `reset` and the
  // class's closing brace.
  it("leaves out an edit that reaches across removed lines", () => {
    const blank = sample.after.indexOf("  }\n\n}\n") + "  }\n".length
    expect(blank).toBeGreaterThan("  }\n".length)
    expect(settle({ offset: blank, length: "\n}".length, text: "\n  // tail\n}" }).before).toBe(sample.before)
  })

  it("leaves out typing at the end of a changed last line that has no newline", () => {
    const before = "a\nb"
    const after = "a\nb changed"
    expect(mirrorChanges(before, after, [{ offset: after.length, length: 0, text: "!" }])).toBe(before)
  })
})

// What a revert, or an edit made while the review was not looking, leaves
// behind: only the text as it reads now, with no edits to go by.
describe("carrying over a change the review did not see being made (#818)", () => {
  const rewritten = "    const total = items.filter(Boolean).length\n    log(total)\n"
  // The before-copy once the first of the two changes was kept.
  const keptOne = sample.before.replace("    const total = items.length\n", rewritten)

  it("takes a file put back as it was for no change, the removed lines included, whatever had been kept", () => {
    expect(keptOne).not.toBe(sample.before)
    for (const before of [sample.before, keptOne, sample.after]) expect(carryOver(before, sample.after, sample.before)).toBe(sample.before)
  })

  it("carries changes above and below the agent's to where those lines sit in the before-copy", () => {
    expect(carryOver(sample.before, sample.after, `// mine\n${sample.after}// and mine\n`)).toBe(`// mine\n${sample.before}// and mine\n`)
  })

  it("leaves a change inside the agent's out, so Undo takes it back with the change", () => {
    expect(carryOver(sample.before, sample.after, sample.after.replace("log(total)", "log(total + 1)"))).toBe(sample.before)
  })
})
