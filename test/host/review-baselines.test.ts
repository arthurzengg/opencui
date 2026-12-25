import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import { ReviewBaselines, type ReviewFiles } from "../../src/review/baselines"
import { editorChanges, type EditorChange } from "../../src/review/editor-changes"
import { revertChanges } from "../../src/review/line-diff"
import type { TurnFileDiff } from "../../src/backend/types"

// Two turns as scratch servers answered them, next to the files as they were
// before and after each (see review-patch-sides.test.ts).
type Turn = { before: Record<string, { text: string } | null>; after: Record<string, { text: string } | null>; diff: TurnFileDiff[] }
const load = (name: string) => (JSON.parse(readFileSync(new URL(`./recorded/${name}`, import.meta.url), "utf8")) as { turns: Record<string, Turn> }).turns
const servers = { "1.19.6": load("v1-turn-diff.json"), "2.4.1": load("v2-turn-diff.json") }

const uriOf = (path: string) => `file:///repo/${path}`

/** The files the review reads and writes, held in memory. */
function disk(contents: Record<string, { text: string } | null>) {
  const files = new Map<string, string>()
  for (const [path, value] of Object.entries(contents)) if (value) files.set(uriOf(path), value.text)
  const unreadable = new Set<string>()
  const access: ReviewFiles = {
    read: async (uri) => (unreadable.has(uri) ? undefined : (files.get(uri) ?? null)),
    rewrite: async (uri, from, to) => {
      if (files.get(uri) !== from) return false
      files.set(uri, to)
      return true
    },
    create: async (uri, text) => {
      if (files.has(uri)) return false
      files.set(uri, text)
      return true
    },
    remove: async (uri) => files.delete(uri),
  }
  return { files, unreadable, access }
}

const targets = (turn: Turn) => turn.diff.map((diff) => ({ uri: uriOf(diff.file), path: diff.file, diff }))

function reviewOf(turn: Turn) {
  const store = disk(turn.after)
  const changed = vi.fn()
  return { ...store, changed, review: new ReviewBaselines(store.access, changed) }
}

describe("files under review against their before-copy (#809)", () => {
  for (const [version, turns] of Object.entries(servers)) {
    it(`lists every text file a turn changed, with the server's counts (${version})`, async () => {
      for (const turn of Object.values(turns)) {
        const { review } = reviewOf(turn)
        await review.seed(targets(turn))
        const kinds = { added: "created", deleted: "deleted", modified: "updated" } as const
        expect(review.rows()).toEqual(
          turn.diff
            // A binary file has an empty patch and stays out.
            .filter((file) => file.patch !== "")
            .map((file) => ({ path: file.file, kind: kinds[file.status], additions: file.additions, deletions: file.deletions })),
        )
      }
    })

    // Line endings, missing final newlines, emptied, created and deleted files.
    it(`Undo puts every file back byte for byte (${version})`, async () => {
      for (const turn of Object.values(turns)) {
        const { review, files } = reviewOf(turn)
        await review.seed(targets(turn))
        const pending = review.rows().map((row) => row.path)
        for (const path of pending) expect(await review.undo(path), path).toBe("done")
        for (const path of pending) expect(files.get(uriOf(path)) ?? null, path).toBe(turn.before[path]?.text ?? null)
        expect(review.rows()).toEqual([])
      }
    })
  }

  const edits = servers["2.4.1"].edits!
  const sample = "src/sample.ts"
  const only = (path: string) => targets(edits).filter((target) => target.path === path)

  it("Keep settles a file and leaves it as it is", async () => {
    const { review, files } = reviewOf(edits)
    await review.seed(only(sample))
    await review.keep(sample)
    expect(review.rows()).toEqual([])
    expect(files.get(uriOf(sample))).toBe(edits.after[sample]!.text)
  })

  // For the review under auto keep (#872). It is called by the one told of
  // every change: announcing this one would call it again without end.
  it("keeps every file as last seen, with no word to anyone", async () => {
    const { review, files, changed } = reviewOf(edits)
    await review.seed(targets(edits))
    changed.mockClear()
    review.keepAll()
    expect(review.rows()).toEqual([])
    expect(changed).not.toHaveBeenCalled()
    // Kept, not let go: a diff left open reads as no change.
    expect(review.beforeOf(uriOf(sample))).toBe(edits.after[sample]!.text)
    expect(files.get(uriOf(sample))).toBe(edits.after[sample]!.text)
  })

  // While the agent is still writing, the diff can describe a file one step
  // behind the disk. A before-copy taken then would not be the file's.
  // What the editor's marks are drawn from (#811).
  // What the status bar counts and the diff editor shows (#816).
  it("counts the changes awaiting review and hands out a held file's before-copy, kept or not", async () => {
    const turn = servers["2.4.1"].edits!
    const { review } = reviewOf(turn)
    await review.seed(targets(turn))
    // Two in notes.md, two in src/sample.ts, one for each of the other three files.
    expect(review.changeCount()).toBe(7)
    expect(review.pendingEntries().map((entry) => entry.path)).toEqual(turn.diff.map((file) => file.file))
    expect(review.beforeOf(uriOf("notes.md"))).toBe(turn.before["notes.md"]!.text)
    expect(review.beforeOf(uriOf("created.txt"))).toBeNull()
    expect(review.beforeOf(uriOf("elsewhere.txt"))).toBeUndefined()

    await review.keep("notes.md")
    expect(review.changeCount()).toBe(5)
    expect(review.pendingEntries().map((entry) => entry.path)).not.toContain("notes.md")
    // Still held, so a diff left open shows the file as kept: no change.
    expect(review.beforeOf(uriOf("notes.md"))).toBe(turn.after["notes.md"]!.text)
    expect(await review.undo("created.txt")).toBe("done")
    expect(review.changeCount()).toBe(4)
  })

  it("answers a file's before-copy only while the file has changes to review", async () => {
    const { review } = reviewOf(edits)
    await review.seed(targets(edits))
    expect(review.pending(uriOf(sample))?.before).toBe(edits.before[sample]!.text)
    expect(review.pending(uriOf("created.txt"))?.before).toBeNull()
    await review.keep(sample)
    expect(review.pending(uriOf(sample))).toBeUndefined()
    expect(review.pending(uriOf("never-touched.txt"))).toBeUndefined()
  })

  it("waits for a diff that describes the file as it stands", async () => {
    const { review, files } = reviewOf(edits)
    const settled = files.get(uriOf(sample))!
    files.set(uriOf(sample), `${settled}// one more step\n`)
    expect(await review.seed(only(sample))).toEqual([])
    expect(review.rows()).toEqual([])
    files.set(uriOf(sample), settled)
    expect(await review.seed(only(sample))).toEqual([sample])
    expect(review.rows()).toHaveLength(1)
  })

  it("leaves a file it cannot read as text alone", async () => {
    const { review, unreadable } = reviewOf(edits)
    unreadable.add(uriOf(sample))
    await review.seed(only(sample))
    expect(review.rows()).toEqual([])
  })

  // A lockfile or a generated bundle: megabytes held in memory and rewritten
  // to disk with the conversation.
  it("leaves a very large file on the older path", async () => {
    const line = "const filler = 'x'\n"
    const big = line.repeat(120_000)
    const store = disk({ "big.js": { text: `${big}added\n` } })
    const review = new ReviewBaselines(store.access, vi.fn())
    const patch = `@@ -1,120000 +1,120001 @@\n${big.replace(/^/gm, " ").slice(0, -1)}+added\n`
    expect(patch.length).toBeGreaterThan(2_000_000)
    await review.seed([{ uri: uriOf("big.js"), path: "big.js", diff: { file: "big.js", status: "modified", patch, additions: 1, deletions: 0 } }])
    expect(review.rows()).toEqual([])
  })

  it("keeps the first before-copy when a later turn changes the file again", async () => {
    const { review, files } = reviewOf(edits)
    await review.seed(only(sample))
    files.set(uriOf(sample), "export const rewritten = true\n")
    // The later turn's diff starts from where the first one ended.
    await review.seed(only(sample))
    expect(review.rows()).toEqual([{ path: sample, kind: "updated", additions: 1, deletions: 24 }])
    expect(await review.undo(sample)).toBe("done")
    expect(files.get(uriOf(sample))).toBe(edits.before[sample]!.text)
  })

  it("does not bring back a file kept during the turn, and forgets it when the next turn begins", async () => {
    const { review } = reviewOf(edits)
    await review.seed(only(sample))
    await review.keep(sample)
    await review.seed(only(sample))
    expect(review.rows()).toEqual([])
    expect(review.paths()).toEqual([sample])
    review.startTurn()
    expect(review.paths()).toEqual([])
  })

  it("follows a file the agent changed again outside the editor", async () => {
    const { review, files } = reviewOf(edits)
    await review.seed(only("notes.md"))
    files.set(uriOf("notes.md"), `${files.get(uriOf("notes.md"))}one more line\n`)
    await review.follow()
    expect(review.rows()).toEqual([{ path: "notes.md", kind: "updated", additions: 3, deletions: 2 }])
  })

  it("refuses to undo a file that is no longer what it last saw, and writes nothing", async () => {
    const { review, files } = reviewOf(edits)
    await review.seed(only(sample))
    files.set(uriOf(sample), "someone else's content\n")
    expect(await review.undo(sample)).toBe("moved")
    expect(files.get(uriOf(sample))).toBe("someone else's content\n")
    expect(review.rows()).toHaveLength(1)
  })

  // Undoing a created file removes it, and removing asks no questions: the
  // check before it is all that stands between Undo and someone's work.
  it("does not remove a created file that changed behind it", async () => {
    const { review, files } = reviewOf(edits)
    await review.seed(only("created.txt"))
    files.set(uriOf("created.txt"), "now holding someone's work\n")
    expect(await review.undo("created.txt")).toBe("moved")
    expect(files.get(uriOf("created.txt"))).toBe("now holding someone's work\n")
  })

  describe("an open document changes", () => {
    const after = edits.after[sample]!.text
    const before = edits.before[sample]!.text
    const typed = { offset: 0, length: 0, text: "// mine\n" }

    it("carries the user's edit outside the agent's changes, and Undo takes back only the agent's", async () => {
      const { review, files } = reviewOf(edits)
      await review.seed(only(sample))
      const counts = review.rows()
      files.set(uriOf(sample), `// mine\n${after}`)
      review.documentChanged(uriOf(sample), `// mine\n${after}`, [typed], "typed")
      expect(review.rows()).toEqual(counts)
      expect(await review.undo(sample)).toBe("done")
      expect(files.get(uriOf(sample))).toBe(`// mine\n${before}`)
    })

    // A document that reloads while a turn runs was written by the agent.
    it("counts a reload during a turn as the agent's change", async () => {
      const { review, files } = reviewOf(edits)
      await review.seed(only(sample))
      files.set(uriOf(sample), `// agent\n${after}`)
      review.documentChanged(uriOf(sample), `// agent\n${after}`, [{ ...typed, text: "// agent\n" }], "agent")
      expect(review.rows()[0]).toMatchObject({ additions: 3, deletions: 3 })
      expect(await review.undo(sample)).toBe("done")
      expect(files.get(uriOf(sample))).toBe(before)
    })

    // An editor announces the review's own write while the save behind it
    // is still under way, so the review hears of it in the middle of its
    // Undo. The recorded file lost two lines with nothing written for them.
    it("does not take its own Undo for the user's edit (#813)", async () => {
      const { review, files, access } = reviewOf(edits)
      await review.seed(only(sample))
      const rewrite = access.rewrite
      access.rewrite = async (uri, from, to) => {
        const done = await rewrite(uri, from, to)
        if (done) review.documentChanged(uri, to, revertChanges(to, from), "typed")
        return done
      }
      expect(await review.undo(sample)).toBe("done")
      expect(review.beforeOf(uriOf(sample))).toBe(before)
      files.set(uriOf(sample), `// mine\n${before}`)
      review.documentChanged(uriOf(sample), `// mine\n${before}`, [typed], "typed")
      expect(review.rows()).toEqual([])
    })

    // Only while the review is writing: the same text reached later, by the
    // editor's own undo and redo of that write, is the user's doing.
    it("takes the same text for the user's once its own write is over", async () => {
      const { review, files } = reviewOf(edits)
      await review.seed(only(sample))
      expect(await review.undo(sample)).toBe("done")
      const whole = (from: string, to: string) => [{ offset: 0, length: from.length, text: to }]
      files.set(uriOf(sample), after)
      review.documentChanged(uriOf(sample), after, whole(before, after), "typed")
      files.set(uriOf(sample), before)
      review.documentChanged(uriOf(sample), before, whole(after, before), "typed")
      expect(review.rows()).toEqual([])
    })

    it("ignores a document it does not hold", () => {
      const { review, changed } = reviewOf(edits)
      review.documentChanged(uriOf(sample), "anything", [typed], "typed")
      expect(changed).not.toHaveBeenCalled()
    })
  })

  // /undo has the server put a turn's files back, and /redo has it write
  // them again. Another chat shown, or no window at all, leaves the review
  // not looking while files change.
  describe("files changed by other hands than the agent's (#818)", () => {
    const uri = uriOf(sample)
    const after = edits.after[sample]!.text
    const before = edits.before[sample]!.text
    const put = (files: Map<string, string>, contents: Record<string, { text: string } | null>) => {
      for (const [path, value] of Object.entries(contents)) {
        if (value) files.set(uriOf(path), value.text)
        else files.delete(uriOf(path))
      }
    }
    /** The whole turn under review, with one file and one change of another kept. */
    async function partlyKept() {
      const held = reviewOf(edits)
      await held.review.seed(targets(edits))
      await held.review.keep("notes.md")
      await held.review.keepChange(uri, editorChanges(before, after)[0]!)
      return held
    }

    it("lists nothing once a revert has put the files back, whatever was kept of them", async () => {
      const { review, files } = await partlyKept()
      put(files, edits.before)
      await review.resync()
      expect(review.rows()).toEqual([])
    })

    it("brings the review back as it was when the revert is taken back", async () => {
      const { review, files } = await partlyKept()
      const rows = review.rows()
      const snapshot = review.snapshot()
      put(files, edits.before)
      await review.resync()
      put(files, edits.after)
      // One file did not come back as it was: it is read as after any revert.
      files.set(uriOf("shell.txt"), "someone else's line\n")
      // An open editor reports its file before the review is told of the redo.
      review.documentChanged(uri, after, [{ offset: 0, length: before.length, text: after }], "disk")
      await review.restore(snapshot)
      expect(rows.map((row) => row.path)).toEqual(["created.txt", "doomed.txt", "shell.txt", sample])
      expect(review.rows()).toEqual(rows.filter((row) => row.path !== "shell.txt"))
      expect(review.list().find((entry) => entry.path === "shell.txt")!.after).toBe("someone else's line\n")
    })

    it("takes a file as it reads after not looking: the user's line is no change, and Undo leaves it in", async () => {
      const { review, files } = reviewOf(edits)
      await review.seed(only(sample))
      const counts = review.rows()
      files.set(uri, `// mine\n${after}`)
      await review.resync()
      expect(review.rows()).toEqual(counts)
      expect(await review.undo(sample)).toBe("done")
      expect(files.get(uri)).toBe(`// mine\n${before}`)
    })

    // An editor reports a file rewritten under it as one edit. Where the only
    // change was a removal, that edit puts lines in at the very place they
    // went from, which typing there would not undo.
    it("lets go of a removal that a rewrite from disk took back", () => {
      const { review } = reviewOf(edits)
      const removed = "  // trailing helper\n  noop()\n"
      const offset = before.indexOf(removed)
      const gone = before.replace(removed, "")
      const removal = [{ path: sample, kind: "updated", additions: 0, deletions: 2 }]
      review.load([{ uri, path: sample, before, after: gone }])
      expect(review.rows()).toEqual(removal)
      // A line typed at that place is the user's, and the removal stands.
      const typed = { offset, length: 0, text: "  // mine\n" }
      review.documentChanged(uri, gone.slice(0, offset) + typed.text + gone.slice(offset), [typed], "typed")
      expect(review.rows()).toEqual(removal)

      review.load([{ uri, path: sample, before, after: gone }])
      review.documentChanged(uri, before, [{ offset, length: 0, text: removed }], "disk")
      expect(review.rows()).toEqual([])
    })

    // A saved file is read from the disk, ahead of its editor. What is drawn
    // on the document is drawn again when the editor has the text too.
    it("says so when an editor catches up with a text it already holds", async () => {
      const { review, changed } = reviewOf(edits)
      await review.seed(only(sample))
      changed.mockClear()
      review.documentChanged(uri, after, [], "agent")
      expect(changed).toHaveBeenCalledTimes(1)
    })
  })

  // Undo edits a file through its document, and VS Code holds 50 documents
  // open for an extension: with 303 files undone at once some fifty were
  // written and the rest refused (seen in a real window on 1.143.1).
  it("writes one file at a time however many are undone at once (#822)", async () => {
    const { review, access, files } = reviewOf(edits)
    await review.seed(targets(edits))
    let writing = 0
    let most = 0
    const counted = <Args extends unknown[], Result>(write: (...args: Args) => Promise<Result>) => async (...args: Args) => {
      most = Math.max(most, ++writing)
      await new Promise((resolve) => setTimeout(resolve, 1))
      writing--
      return write(...args)
    }
    Object.assign(access, { rewrite: counted(access.rewrite), create: counted(access.create), remove: counted(access.remove) })
    const pending = review.rows().map((row) => row.path)
    // A Keep asked for while its file is being undone waits too: it would
    // settle the file at the text the Undo is taking away.
    const asked = [...pending.map((path) => review.undo(path)), review.keep(sample)]
    expect(await Promise.all(asked)).toEqual([...pending.map(() => "done"), undefined])
    expect(most).toBe(1)
    for (const path of pending) expect(files.get(uriOf(path)) ?? null, path).toBe(edits.before[path]?.text ?? null)
    expect(review.beforeOf(uriOf(sample))).toBe(edits.before[sample]!.text)
  })

  it("has a file written quietly only when it is undone as one of many (#822)", async () => {
    const { review, access } = reviewOf(edits)
    await review.seed(targets(edits))
    const quiet: Array<boolean | undefined> = []
    const rewrite = access.rewrite
    access.rewrite = (uri, from, to, flag) => {
      quiet.push(flag)
      return rewrite(uri, from, to)
    }
    await review.undo(sample, true)
    await review.undo("notes.md")
    expect(quiet).toEqual([true, false])
  })

  it("goes on to the next Undo after one that failed outright (#822)", async () => {
    const { review, access, files } = reviewOf(edits)
    await review.seed(targets(edits))
    const rewrite = access.rewrite
    access.rewrite = async (uri, from, to) => {
      if (uri === uriOf(sample)) throw new Error("Document has been closed")
      return rewrite(uri, from, to)
    }
    const [failed, next] = await Promise.allSettled([review.undo(sample), review.undo("notes.md")])
    expect(failed.status).toBe("rejected")
    expect(next).toEqual({ status: "fulfilled", value: "done" })
    expect(files.get(uriOf("notes.md"))).toBe(edits.before["notes.md"]!.text)
  })

  // The recorded file has two changes: a line rewritten as two, and two
  // lines removed further down. Each is named the way an editor drew it.
  describe("one change at a time (#814)", () => {
    const uri = uriOf(sample)
    const after = edits.after[sample]!.text
    const before = edits.before[sample]!.text
    const [rewrite, removal] = editorChanges(before, after) as [EditorChange, EditorChange]
    const removalUndone = after.replace("\n}\n\nexport function log", "\n  // trailing helper\n  noop()\n}\n\nexport function log")

    it("keeps one change: the file is untouched and only the other is left to review", async () => {
      const { review, files } = reviewOf(edits)
      await review.seed(only(sample))
      await review.keepChange(uri, rewrite)
      expect(files.get(uri)).toBe(after)
      expect(review.rows()).toEqual([{ path: sample, kind: "updated", additions: 0, deletions: 2 }])
      // Undo of the file now takes back the removal alone.
      expect(await review.undo(sample)).toBe("done")
      expect(files.get(uri)).toBe(removalUndone)
    })

    it("undoes one change in the file and leaves the other pending", async () => {
      const { review, files } = reviewOf(edits)
      await review.seed(only(sample))
      expect(await review.undoChange(uri, removal)).toBe("done")
      expect(files.get(uri)).toBe(removalUndone)
      expect(review.rows()).toEqual([{ path: sample, kind: "updated", additions: 2, deletions: 1 }])
      expect(await review.undoChange(uri, rewrite)).toBe("done")
      expect(files.get(uri)).toBe(before)
      expect(review.rows()).toEqual([])
    })

    // Two rows clicked one after the other, and a third click on a row that
    // the first two have since settled.
    it("settles changes asked for at once in the order they were asked for (#822)", async () => {
      const { review, files } = reviewOf(edits)
      await review.seed(only(sample))
      const asked = [review.undoChange(uri, removal), review.undoChange(uri, rewrite), review.keepChange(uri, rewrite)]
      expect(await Promise.all(asked)).toEqual(["done", "done", undefined])
      expect(files.get(uri)).toBe(before)
      expect(review.beforeOf(uri)).toBe(before)
    })

    it("writes nothing for a change that is no longer there", async () => {
      const { review, files } = reviewOf(edits)
      await review.seed(only(sample))
      await review.keepChange(uri, rewrite)
      expect(await review.undoChange(uri, rewrite)).toBe("unknown")
      // Drawn before a line was typed above it: it points one line too high.
      files.set(uri, `// mine\n${after}`)
      review.documentChanged(uri, `// mine\n${after}`, [{ offset: 0, length: 0, text: "// mine\n" }], "typed")
      expect(await review.undoChange(uri, removal)).toBe("unknown")
      expect(files.get(uri)).toBe(`// mine\n${after}`)
    })

    it("refuses to undo a change in a file that is no longer what it last saw", async () => {
      const { review, files } = reviewOf(edits)
      await review.seed(only(sample))
      files.set(uri, `${after}// behind its back\n`)
      expect(await review.undoChange(uri, removal)).toBe("moved")
      expect(files.get(uri)).toBe(`${after}// behind its back\n`)
    })

    it("treats a file the agent created as one change", async () => {
      const created = uriOf("created.txt")
      const [whole] = editorChanges(null, edits.after["created.txt"]!.text)
      const kept = reviewOf(edits)
      await kept.review.seed(only("created.txt"))
      await kept.review.keepChange(created, whole!)
      expect(kept.review.rows()).toEqual([])
      expect(kept.files.has(created)).toBe(true)
      const undone = reviewOf(edits)
      await undone.review.seed(only("created.txt"))
      expect(await undone.review.undoChange(created, whole!)).toBe("done")
      expect(undone.files.has(created)).toBe(false)
    })
  })
})
