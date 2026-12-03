import * as vscode from "vscode"
import { reviewedFile, type DiffFile } from "./before-documents"
import { SHOW_IN_EDITOR, shownInEditor, type DocumentChanges } from "./document-changes"
import { neighbourChange, type EditorChange } from "./editor-changes"

export const NEXT_CHANGE = "opencui.review.nextChange"
export const PREVIOUS_CHANGE = "opencui.review.previousChange"
export const KEEP_FILE = "opencui.review.keepFile"
export const UNDO_FILE = "opencui.review.undoFile"

// Context keys the manifest's menus and key bindings read. An editor's title
// shows the review's buttons while its `resource` is among the URIs.
const PENDING_URIS = "opencui.review.pendingUris"
const UNDO_WAITS = "opencui.review.undoWaits"

const NOTHING_TO_REVIEW = "OpenCode Panel: no changes to review."

/** What the review holds, as the editor's navigation needs it. */
export type ReviewOverview = {
  /** The files with changes to review, in the card's order. */
  files(): DiffFile[]
  /** How many separate changes await review. */
  changeCount(): number
  /** The agent is working, and Undo is held back until it finishes. */
  undoWaits(): boolean
}

/**
 * Getting around the changes awaiting review (#816): a count in the status
 * bar, the context that shows the review's buttons in an editor's title, and
 * the step from one change to the next, across files. A deleted file has no
 * editor: the step to it opens its diff, which shows what it held.
 */
export class EditorNavigation implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem
  private readonly subscriptions: vscode.Disposable[]
  private context = { uris: "", undoWaits: false }

  constructor(
    private readonly changes: DocumentChanges,
    private readonly review: ReviewOverview,
    private readonly diffs: { open(file: DiffFile): Promise<void> },
  ) {
    // Beside the panel's other two items, which sit at 100 and 99.
    this.item = vscode.window.createStatusBarItem("opencui.review", vscode.StatusBarAlignment.Right, 98)
    this.item.name = "OpenCode Panel: Changes to Review"
    this.item.command = NEXT_CHANGE
    this.subscriptions = [
      this.item,
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(SHOW_IN_EDITOR)) this.refresh()
      }),
    ]
    this.refresh()
  }

  /** The review changed, or what may be done to it. */
  refresh() {
    const shown = shownInEditor()
    // A deleted file has no editor whose title could show the buttons.
    this.setContext(shown ? this.review.files().flatMap((file) => (file.after === null ? [] : [file.uri])) : [], this.review.undoWaits())
    const count = shown ? this.review.changeCount() : 0
    if (!count) {
      this.item.hide()
      return
    }
    this.item.text = `$(diff) ${count} ${count === 1 ? "change" : "changes"} to review`
    this.item.tooltip = `${count === 1 ? "1 change by opencode awaits" : `${count} changes by opencode await`} review. Click to go to the next one.`
    this.item.show()
  }

  /**
   * Moves to the next (or previous) change: in the active editor's file while
   * it has one that way, then in the next file under review, round to where
   * it started. Every file under review is a stop, so the count in the status
   * bar is what a walk through them comes past.
   */
  async go(direction: 1 | -1): Promise<void> {
    const files = shownInEditor() ? this.review.files() : []
    const editor = vscode.window.activeTextEditor
    // A diff's side stands for its file, so the walk goes on from a deleted file's diff.
    const active = editor ? reviewedFile(editor.document.uri) : undefined
    const here = files.findIndex((file) => file.uri === active)
    if (editor && here >= 0) {
      // A diff's side that is not the file itself has no changes of its own.
      const change = neighbourChange(this.changes.of(editor.document), editor.selection.active.line, direction)
      if (change) {
        reveal(editor, change)
        return
      }
    }
    // From a file outside the review the first step lands on the first file
    // (or, going back, the last).
    const from = here >= 0 ? here : direction > 0 ? -1 : files.length
    for (let step = 1; step <= files.length; step++) {
      const file = files[(((from + direction * step) % files.length) + files.length) % files.length]!
      if (file.after === null) {
        await this.diffs.open(file)
        return
      }
      // A file that went away since the review last looked is passed over.
      const document = await Promise.resolve(vscode.workspace.openTextDocument(vscode.Uri.parse(file.uri, true))).catch(() => undefined)
      if (!document) continue
      const changes = this.changes.of(document)
      const change = direction > 0 ? changes[0] : changes.at(-1)
      const shown = await vscode.window.showTextDocument(document)
      // An empty file the agent created has no line to point at.
      if (change) reveal(shown, change)
      return
    }
    vscode.window.setStatusBarMessage(NOTHING_TO_REVIEW, 4000)
  }

  dispose() {
    this.setContext([], false)
    for (const subscription of this.subscriptions) subscription.dispose()
  }

  // Each call crosses to the window's process, so a key is set only when it changed.
  private setContext(uris: string[], undoWaits: boolean) {
    const joined = uris.join("\n")
    if (joined !== this.context.uris) void vscode.commands.executeCommand("setContext", PENDING_URIS, uris)
    if (undoWaits !== this.context.undoWaits) void vscode.commands.executeCommand("setContext", UNDO_WAITS, undoWaits)
    this.context = { uris: joined, undoWaits }
  }
}

/** The say-so for a navigation command run before any review exists. */
export function nothingToReview() {
  vscode.window.setStatusBarMessage(NOTHING_TO_REVIEW, 4000)
}

function reveal(editor: vscode.TextEditor, change: EditorChange) {
  const start = new vscode.Position(change.line, 0)
  editor.selection = new vscode.Selection(start, start)
  // The whole change, so a tall one is not left with its first line at the bottom edge.
  const last = change.line + Math.max(change.count, 1) - 1
  editor.revealRange(new vscode.Range(change.line, 0, last, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport)
}
