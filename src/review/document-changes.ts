import * as vscode from "vscode"
import { editorChanges, type EditorChange } from "./editor-changes"

/** The before-copy of a file with changes to review; undefined for any other file. */
export type PendingBefore = (uri: string) => { before: string | null } | undefined

const SETTING = "review.showInEditor"
/** The setting as a configuration change names it. */
export const SHOW_IN_EDITOR = `opencui.${SETTING}`

/** Whether the review shows in editors at all. */
export function shownInEditor(): boolean {
  return vscode.workspace.getConfiguration("opencui").get<boolean>(SETTING) !== false
}

/**
 * The changes awaiting review in open documents, for everything that shows
 * them in an editor. They are worked out from the document as it reads now,
 * so they hold while the user types, and once per version of its text. A
 * document has none while the setting is off.
 */
export class DocumentChanges {
  private computed = new Map<string, { version: number; before: string | null; changes: EditorChange[] }>()

  constructor(private readonly pending: PendingBefore) {}

  of(document: vscode.TextDocument): EditorChange[] {
    const uri = document.uri.toString()
    const entry = shownInEditor() ? this.pending(uri) : undefined
    if (!entry) {
      this.computed.delete(uri)
      return []
    }
    const held = this.computed.get(uri)
    if (held && held.version === document.version && held.before === entry.before) return held.changes
    const changes = editorChanges(entry.before, document.getText())
    this.computed.set(uri, { version: document.version, before: entry.before, changes })
    return changes
  }

  /** Lets go of every document but these. */
  keepOnly(uris: ReadonlySet<string>) {
    for (const uri of this.computed.keys()) if (!uris.has(uri)) this.computed.delete(uri)
  }
}
