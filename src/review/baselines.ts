import type { TurnFileDiff } from "../backend/turn-diff"
import { hunkOf, type EditorChange } from "./editor-changes"
import { carryOver, countChanges, mirrorChanges, applyChanges, splitLines, type TextChange } from "./line-diff"
import { patchSides } from "./patch-sides"

/**
 * One file under review: its text before the agent touched it and the text
 * the review last saw. `null` is a file that does not exist, so a created
 * file has no `before` and a deleted one no `after`.
 */
export type ReviewEntry = {
  uri: string
  /** Shown in the review card; relative to the workspace where it can be. */
  path: string
  /**
   * Other spellings of the same file. Tool results name a file by its
   * absolute path, or relative to the git root, depending on the tool.
   */
  names?: string[]
  before: string | null
  after: string | null
}

/** A pending file as the review card lists it. */
export type ReviewFileRow = {
  path: string
  kind: "created" | "updated" | "deleted"
  additions: number
  deletions: number
}

/** What the review reads and writes. Every text is the one VS Code shows for the file. */
export type ReviewFiles = {
  /** `null`: no such file. `undefined`: it is there but cannot be read as that text. */
  read(uri: string): Promise<string | null | undefined>
  /**
   * Turns the file from `from` into `to`. False, with nothing written, when
   * the file is not `from`. `quiet`: the file is one of many, and one that no
   * document holds is written where it lies instead of being opened.
   */
  rewrite(uri: string, from: string, to: string, quiet?: boolean): Promise<boolean>
  /** Writes a file that does not exist. False when it does. */
  create(uri: string, text: string): Promise<boolean>
  remove(uri: string): Promise<boolean>
}

/**
 * A before-copy is the whole file, held in memory and written to disk with
 * the conversation. Past this size a file stays on the review's older path.
 */
const MAX_PATCH_LENGTH = 2_000_000

/**
 * `moved`: the file is no longer what the review last saw, so nothing was
 * written. `unknown`: the review holds no such file, or no such change.
 */
export type UndoOutcome = "done" | "moved" | "unknown"

/**
 * Who changed an open document: the agent, by a write the editor then showed;
 * the user, in the editor; or the disk under a saved document outside any
 * turn, which a revert does, and a checkout.
 */
export type ChangeOrigin = "agent" | "typed" | "disk"

/** `lines` with `count` of them from `start` replaced, as a text. */
function replaceLines(lines: string[], start: number, count: number, replacement: string[]): string {
  return [...lines.slice(0, start), ...replacement, ...lines.slice(start + count)].join("")
}

/**
 * The files a conversation has under review, each against the text it had
 * before the agent touched it (#809). A file is pending while the two differ:
 * Keep moves the before-copy forward, Undo writes it back.
 *
 * A before-copy comes from a turn's diff and is taken only when the diff's
 * after side is the file as it stands, which is what proves the patch carried
 * the whole file. Undo likewise writes only to a file that still reads as the
 * review last saw it.
 */
export class ReviewBaselines {
  private entries = new Map<string, ReviewEntry>()
  private counts = new WeakMap<ReviewEntry, { before: string | null; after: string | null; additions: number; deletions: number; changes: number }>()
  /** The text the review is itself writing to a file, while it does. */
  private writing = new Map<string, string>()
  /** The Keep or Undo asked for last; the next one waits for it. */
  private acting: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly files: ReviewFiles,
    private readonly changed: () => void,
  ) {}

  load(entries: readonly ReviewEntry[]) {
    this.entries = new Map(entries.map((entry) => [entry.uri, { ...entry }]))
    this.changed()
  }

  list(): ReviewEntry[] {
    return [...this.entries.values()]
  }

  /** The review as it stands, for `restore` to bring back. */
  snapshot(): ReviewEntry[] {
    return this.list().map((entry) => ({ ...entry }))
  }

  /** Every file the review holds, pending or settled, under each name it goes by. */
  paths(): string[] {
    return this.list().flatMap((entry) => [entry.path, ...(entry.names ?? [])])
  }

  tracks(uri: string): boolean {
    return this.entries.has(uri)
  }

  /** The before-copy of a file the review holds, pending or settled. `null`: the agent created the file. */
  beforeOf(uri: string): string | null | undefined {
    return this.entries.get(uri)?.before
  }

  /** The file's entry while it has changes to review. */
  pending(uri: string): ReviewEntry | undefined {
    const entry = this.entries.get(uri)
    return entry && entry.before !== entry.after ? entry : undefined
  }

  /** The files with changes to review, in the order the review took them on. */
  pendingEntries(): ReviewEntry[] {
    return this.list().filter((entry) => entry.before !== entry.after)
  }

  rows(): ReviewFileRow[] {
    return this.pendingEntries().map((entry) => {
      const count = this.count(entry)
      return {
        path: entry.path,
        kind: entry.before === null ? "created" : entry.after === null ? "deleted" : "updated",
        additions: count.additions,
        deletions: count.deletions,
      }
    })
  }

  /** How many separate changes await review. A file created or deleted is one. */
  changeCount(): number {
    return this.pendingEntries().reduce((sum, entry) => sum + this.count(entry).changes, 0)
  }

  private count(entry: ReviewEntry) {
    let count = this.counts.get(entry)
    if (!count || count.before !== entry.before || count.after !== entry.after) {
      count = { before: entry.before, after: entry.after, ...countChanges(entry.before, entry.after) }
      this.counts.set(entry, count)
    }
    return count
  }

  /**
   * A turn begins. Files settled during the last one were kept only so that
   * turn's diff could not bring them back.
   */
  startTurn() {
    let dropped = false
    for (const [uri, entry] of this.entries) {
      if (entry.before !== entry.after) continue
      this.entries.delete(uri)
      dropped = true
    }
    if (dropped) this.changed()
  }

  /**
   * Keeps every file as the review last saw it. Nothing is read and no
   * change is announced: this is for the one told of a change, to have none
   * of it wait (#872).
   */
  keepAll() {
    for (const entry of this.entries.values()) entry.before = entry.after
  }

  /**
   * Folds a turn's diff in. A file the review does not hold gets its
   * before-copy from the diff; one it already holds keeps the older copy and
   * follows the file. Answers the paths taken on.
   */
  async seed(files: ReadonlyArray<{ uri: string; path: string; names?: string[]; diff: TurnFileDiff }>): Promise<string[]> {
    const taken: string[] = []
    let moved = false
    for (const { uri, path, names, diff } of files) {
      const now = await this.files.read(uri)
      if (now === undefined) continue
      const held = this.entries.get(uri)
      if (held) {
        if (held.after !== now) {
          this.move(held, now, "agent")
          moved = true
        }
        continue
      }
      const sides = diff.patch.length > MAX_PATCH_LENGTH ? undefined : patchSides(diff)
      // The diff may be a step behind the file while the agent is still
      // writing; the next one settles it.
      if (!sides || sides.after !== now) continue
      this.entries.set(uri, { uri, path, ...(names?.length ? { names } : {}), before: sides.before, after: now })
      taken.push(path)
    }
    if (moved || taken.length) this.changed()
    return taken
  }

  /** The agent changed files the review holds, outside any open document: read them again. */
  follow(): Promise<void> {
    return this.reread("agent")
  }

  /**
   * Files the review holds may have changed by other hands than the agent's:
   * a revert took a turn back, or the review was not looking (another chat
   * was shown, the window was closed). Read them again; what changed outside
   * the agent's changes is no change to review.
   */
  resync(): Promise<void> {
    return this.reread("other")
  }

  /**
   * A revert was taken back (`/redo`). A file that reads again as it did at
   * `snapshot`, taken before the revert, is reviewed as it was then: what was
   * kept stays kept, what was pending is pending again. Any other file is
   * read as after a revert.
   */
  async restore(snapshot: readonly ReviewEntry[]): Promise<void> {
    let moved = false
    for (const was of snapshot) {
      const entry = this.entries.get(was.uri)
      if (!entry || (entry.before === was.before && entry.after === was.after)) continue
      const now = await this.files.read(was.uri)
      if (now !== was.after || this.entries.get(was.uri) !== entry) continue
      entry.before = was.before
      entry.after = now
      moved = true
    }
    if (moved) this.changed()
    await this.resync()
  }

  private async reread(by: "agent" | "other") {
    let moved = false
    for (const entry of this.list()) {
      const now = await this.files.read(entry.uri)
      if (now === undefined || now === entry.after) continue
      // The entry may have been dropped while the file was being read.
      if (this.entries.get(entry.uri) !== entry) continue
      this.move(entry, now, by)
      moved = true
    }
    if (moved) this.changed()
  }

  /**
   * An open document the review holds changed. The agent's writes move the
   * file forward; anyone else's edits are carried into the before-copy where
   * they fall outside the agent's changes.
   */
  documentChanged(uri: string, text: string, changes: readonly TextChange[], origin: ChangeOrigin) {
    const entry = this.entries.get(uri)
    if (!entry) return
    if (entry.after !== text) {
      // An editor reports the review's own Undo like any edit. Carried over as
      // the user's, lines put back where the agent had only removed some would
      // end up in the before-copy twice (#813).
      const own = this.writing.get(uri) === text
      this.move(entry, text, own || origin === "agent" ? "agent" : "other", origin === "typed" ? changes : undefined)
    }
    // Told even when the text is the one already held: a saved file is read
    // from the disk, ahead of its editor, and what is drawn on the document
    // has to follow once the editor has caught up.
    this.changed()
  }

  /**
   * A file reads differently. By the agent's hand the file only moves
   * forward. By another's, the before-copy follows where the difference lies
   * outside the agent's changes: `typed` are the edits as an editor reported
   * them, and without them the two texts are compared.
   */
  private move(entry: ReviewEntry, now: string | null, by: "agent" | "other", typed?: readonly TextChange[]) {
    if (by === "other" && entry.before !== null && entry.after !== null && now !== null) {
      entry.before = typed && applyChanges(entry.after, typed) === now ? mirrorChanges(entry.before, entry.after, typed) : carryOver(entry.before, entry.after, now)
    }
    entry.after = now
  }

  /**
   * Keep and Undo run one at a time, in the order they were asked for. Undo
   * edits a file through its document, and VS Code holds only so many
   * documents open on an extension's behalf (50): hundreds of files undone at
   * once lost theirs before the edit was applied, and stayed as they were
   * (#822).
   */
  private oneAtATime<T>(act: () => Promise<T>): Promise<T> {
    const run = this.acting.then(act, act)
    this.acting = run
    return run
  }

  keep(path: string): Promise<void> {
    return this.oneAtATime(async () => {
      const entry = this.byPath(path)
      if (entry) await this.keepFile(entry)
    })
  }

  /** `quiet`: the file is one of many being undone, see `ReviewFiles.rewrite`. */
  undo(path: string, quiet = false): Promise<UndoOutcome> {
    return this.oneAtATime(async () => {
      const entry = this.byPath(path)
      return entry ? this.undoFile(entry, quiet) : "unknown"
    })
  }

  /**
   * Keeps one change of a file as an editor drew it: the before-copy takes
   * the lines that change wrote, and the file's other changes stay pending.
   * A file the agent created is one change.
   */
  keepChange(uri: string, drawn: EditorChange): Promise<void> {
    return this.oneAtATime(async () => {
      const entry = this.entries.get(uri)
      if (!entry) return
      if (entry.before === null) return this.keepFile(entry)
      const now = await this.files.read(uri)
      if (typeof now !== "string") return
      const before = splitLines(entry.before)
      const after = splitLines(now)
      const hunk = hunkOf(before, after, drawn)
      if (!hunk) return
      entry.after = now
      entry.before = replaceLines(before, hunk.beforeStart, hunk.beforeCount, after.slice(hunk.afterStart, hunk.afterStart + hunk.afterCount))
      this.changed()
    })
  }

  /** Undoes one change of a file: the file gets back the lines that change replaced. */
  undoChange(uri: string, drawn: EditorChange): Promise<UndoOutcome> {
    return this.oneAtATime(async () => {
      const entry = this.entries.get(uri)
      if (!entry) return "unknown"
      if (entry.before === null) return this.undoFile(entry)
      const now = await this.files.read(uri)
      if (typeof now !== "string" || now !== entry.after) return "moved"
      const before = splitLines(entry.before)
      const after = splitLines(now)
      const hunk = hunkOf(before, after, drawn)
      if (!hunk) return "unknown"
      const restored = replaceLines(after, hunk.afterStart, hunk.afterCount, before.slice(hunk.beforeStart, hunk.beforeStart + hunk.beforeCount))
      if (!(await this.write(uri, now, restored))) return "moved"
      entry.after = restored
      this.changed()
      return "done"
    })
  }

  private async keepFile(entry: ReviewEntry): Promise<void> {
    const now = await this.files.read(entry.uri)
    if (now !== undefined) entry.after = now
    entry.before = entry.after
    this.changed()
  }

  private async undoFile(entry: ReviewEntry, quiet = false): Promise<UndoOutcome> {
    const now = await this.files.read(entry.uri)
    if (now === undefined || now !== entry.after) return "moved"
    const done =
      entry.before === null
        ? await this.files.remove(entry.uri)
        : entry.after === null
          ? await this.files.create(entry.uri, entry.before)
          : await this.write(entry.uri, entry.after, entry.before, quiet)
    if (!done) return "moved"
    entry.after = entry.before
    this.changed()
    return "done"
  }

  private async write(uri: string, from: string, to: string, quiet = false): Promise<boolean> {
    this.writing.set(uri, to)
    try {
      return await this.files.rewrite(uri, from, to, quiet)
    } finally {
      this.writing.delete(uri)
    }
  }

  private byPath(path: string): ReviewEntry | undefined {
    return this.list().find((entry) => entry.path === path)
  }
}
