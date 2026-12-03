import * as vscode from "vscode"
import { OPEN_DIFF } from "./before-documents"
import { SHOW_IN_EDITOR, type DocumentChanges } from "./document-changes"
import { removedPreview } from "./editor-changes"

export const KEEP_CHANGE = "opencui.review.keepChange"
export const UNDO_CHANGE = "opencui.review.undoChange"

/**
 * The Keep / Undo row above each change awaiting review in an open file
 * (#814), as CodeLenses. A change that removed lines says how many, and that
 * opens the file's diff at the change (#816).
 *
 * Each command gets the document, the version of its text the row was drawn
 * on, and the change. A row stays on screen for a moment after the text moves
 * on, so it answers only for the text it was drawn on.
 */
export class EditorRows implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>()
  private readonly subscriptions: vscode.Disposable[]

  /** `undoWaits`: the agent is working, and Undo is held back until it finishes. */
  constructor(changes: DocumentChanges, undoWaits: () => boolean) {
    this.subscriptions = [
      this.changed,
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(SHOW_IN_EDITOR)) this.refresh()
      }),
      vscode.languages.registerCodeLensProvider("*", {
        onDidChangeCodeLenses: this.changed.event,
        provideCodeLenses: (document) => {
          const waits = undoWaits()
          const drawnOn = [document.uri.toString(), document.version]
          return changes.of(document).flatMap((change) => {
            const range = new vscode.Range(change.line, 0, change.line, 0)
            const undo: vscode.Command = waits
              ? // No command: drawn as plain text.
                { title: "Undo when opencode finishes", tooltip: "opencode is still working. Undo is available when it finishes.", command: "" }
              : {
                  title: "$(discard) Undo",
                  tooltip: change.created ? "Delete this file, which opencode created" : "Undo this change",
                  command: UNDO_CHANGE,
                  arguments: [...drawnOn, change],
                }
            const row = [
              new vscode.CodeLens(range, {
                title: "$(check) Keep",
                tooltip: change.created ? "Keep this file" : "Keep this change",
                command: KEEP_CHANGE,
                arguments: [...drawnOn, change],
              }),
              new vscode.CodeLens(range, undo),
            ]
            if (change.removed) {
              const { lines } = removedPreview(change.removed, 0)
              row.push(
                new vscode.CodeLens(range, {
                  title: `$(diff) ${lines === 1 ? "1 line" : `${lines} lines`} removed`,
                  tooltip: "Show what this change removed, in a diff",
                  command: OPEN_DIFF,
                  arguments: [drawnOn[0], change.line],
                }),
              )
            }
            return row
          })
        },
      }),
    ]
  }

  /** The review changed, or what may be done to it. */
  refresh() {
    this.changed.fire()
  }

  dispose() {
    for (const subscription of this.subscriptions) subscription.dispose()
  }
}
