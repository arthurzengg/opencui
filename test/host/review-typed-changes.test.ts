import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TypedChanges, UNSAVED_WAIT_MS } from "../../src/review/typed-changes"

describe("which changes to a document were made in an editor (#826)", () => {
  const uri = "file:///ws/a.ts"
  let changes: TypedChanges
  let settled: string[]
  const settle = (name: string) => (typed: boolean) => settled.push(`${name}: ${typed ? "typed" : "from the disk"}`)

  beforeEach(() => {
    vi.useFakeTimers()
    changes = new TypedChanges()
    settled = []
  })
  afterEach(() => vi.useRealTimers())

  it("knows at once a change its event tells as the user's", () => {
    changes.changed(uri, true, settle("undo"))
    expect(settled).toEqual(["undo: typed"])
  })

  it("takes a change for the user's when its document turns unsaved after it, however late within the wait", () => {
    changes.changed(uri, false, settle("typing"))
    vi.advanceTimersByTime(UNSAVED_WAIT_MS - 1)
    expect(settled).toEqual([])
    changes.turnedUnsaved(uri)
    expect(settled).toEqual(["typing: typed"])
    // Told once: the wait running out afterwards says nothing more.
    vi.advanceTimersByTime(UNSAVED_WAIT_MS)
    expect(settled).toEqual(["typing: typed"])
  })

  it("takes a change for a write from the disk when its document is still saved at the end of the wait", () => {
    changes.changed(uri, false, settle("rewrite"))
    vi.advanceTimersByTime(UNSAVED_WAIT_MS)
    expect(settled).toEqual(["rewrite: from the disk"])
    // Unsaved later is another change's doing.
    changes.turnedUnsaved(uri)
    expect(settled).toEqual(["rewrite: from the disk"])
  })

  it("settles the changes to a document in the order they were made, each with a wait of its own", () => {
    changes.changed(uri, false, settle("rewrite"))
    vi.advanceTimersByTime(UNSAVED_WAIT_MS / 2)
    // The next change to the document comes while the first still waits: the
    // first was no edit, or its document would be unsaved by now.
    changes.changed(uri, false, settle("typing"))
    expect(settled).toEqual(["rewrite: from the disk"])
    // Where the first change's wait would have ended.
    vi.advanceTimersByTime(UNSAVED_WAIT_MS / 2)
    expect(settled).toEqual(["rewrite: from the disk"])
    changes.turnedUnsaved(uri)
    expect(settled).toEqual(["rewrite: from the disk", "typing: typed"])
  })

  it("keeps documents apart", () => {
    changes.changed(uri, false, settle("typing"))
    changes.changed("file:///ws/b.ts", false, settle("rewrite of another file"))
    changes.turnedUnsaved(uri)
    expect(settled).toEqual(["typing: typed"])
    vi.advanceTimersByTime(UNSAVED_WAIT_MS)
    expect(settled).toEqual(["typing: typed", "rewrite of another file: from the disk"])
  })
})
