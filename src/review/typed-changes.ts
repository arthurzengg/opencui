/**
 * Which changes to an open document were made in an editor, as against a
 * write that reached the document from the disk.
 *
 * An editor does not say who changed a document. What tells the two apart is
 * that a document edited in an editor turns unsaved and one reloaded from the
 * disk does not. The editor reports "turned unsaved" in an event of its own,
 * after the one that announces the change: about half a millisecond after,
 * and up to five under heavy load (measured in a real editor). Looking one
 * step of the event loop later missed it about one time in thirty (#826).
 */

/** How long a change waits for its document to turn unsaved before it counts as a write from the disk. */
export const UNSAVED_WAIT_MS = 100

type Waiting = { settle: (typed: boolean) => void; timer: ReturnType<typeof setTimeout> }

export class TypedChanges {
  private waiting = new Map<string, Waiting>()

  /**
   * A document's text changed. `settle` hears, once, whether the change was
   * made in an editor, and the changes to one document settle in the order
   * they were made. `typed` is what the event itself tells: the document was
   * unsaved already, or the change names its reason (an undo, a redo).
   */
  changed(uri: string, typed: boolean, settle: (typed: boolean) => void) {
    // Had the change before this one been made in an editor, its document
    // would have turned unsaved before this one was announced.
    this.release(uri, false)
    if (typed) return settle(true)
    this.waiting.set(uri, { settle, timer: setTimeout(() => this.release(uri, false), UNSAVED_WAIT_MS) })
  }

  /** A document turned unsaved: the change that waits for it was made in an editor. */
  turnedUnsaved(uri: string) {
    this.release(uri, true)
  }

  private release(uri: string, typed: boolean) {
    const waiting = this.waiting.get(uri)
    if (!waiting) return
    this.waiting.delete(uri)
    clearTimeout(waiting.timer)
    waiting.settle(typed)
  }
}
