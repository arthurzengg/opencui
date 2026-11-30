import * as vscode from "vscode"
import { changeAtLine, editorChanges, removedPreview, type EditorChange } from "./editor-changes"

/** The before-copy of a file with changes to review; undefined for any other file. */
export type PendingBefore = (uri: string) => { before: string | null } | undefined

const SETTING = "review.showInEditor"
const REFRESH_DELAY_MS = 30
const HOVER_LINES = 30

// A gutter icon cannot take a theme colour. These are the added and deleted
// gutter colours of the Modern themes.
const ADDED = "#2EA043"
const REMOVED = "#F85149"
const BAR = `<rect x="6" y="0" width="3" height="16" fill="${ADDED}"/>`
const NOTCH = `<path d="M3 0h9L7.5 6z" fill="${REMOVED}"/>`

// Base64, because a `#` in a data URI would start its fragment.
function icon(shapes: string): vscode.Uri {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">${shapes}</svg>`
  return vscode.Uri.parse(`data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`)
}

/**
 * Draws the changes awaiting review in every visible editor of a file under
 * review (#811): the lines that differ from the before-copy are highlighted
 * and marked in the gutter and the overview ruler, a place that lost lines
 * carries a mark of its own, and hovering a change shows what it removed.
 *
 * The changes are worked out from the document as it reads now, so the marks
 * hold while the user types.
 */
export class EditorMarks implements vscode.Disposable {
  private readonly added: vscode.TextEditorDecorationType
  /** The first line of a change that also removed lines. */
  private readonly replaced: vscode.TextEditorDecorationType
  private readonly removed: vscode.TextEditorDecorationType
  private readonly subscriptions: vscode.Disposable[]
  private readonly drawn = new WeakMap<vscode.TextEditor, string>()
  private computed = new Map<string, { version: number; before: string | null; changes: EditorChange[] }>()
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly pending: PendingBefore) {
    const lines = {
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor("diffEditor.insertedLineBackground"),
      overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.addedForeground"),
      overviewRulerLane: vscode.OverviewRulerLane.Left,
      gutterIconSize: "contain",
    }
    this.added = vscode.window.createTextEditorDecorationType({ ...lines, gutterIconPath: icon(BAR) })
    this.replaced = vscode.window.createTextEditorDecorationType({ ...lines, gutterIconPath: icon(BAR + NOTCH) })
    this.removed = vscode.window.createTextEditorDecorationType({
      overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.deletedForeground"),
      overviewRulerLane: vscode.OverviewRulerLane.Left,
      gutterIconPath: icon(NOTCH),
      gutterIconSize: "contain",
    })
    this.subscriptions = [
      this.added,
      this.replaced,
      this.removed,
      vscode.window.onDidChangeVisibleTextEditors(() => this.refresh()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(`opencui.${SETTING}`)) this.refresh()
      }),
      vscode.languages.registerHoverProvider("*", { provideHover: (document, position) => this.hover(document, position) }),
    ]
  }

  /** The review or the editors changed. Coalesced: a file under review changes on every keystroke. */
  refresh() {
    this.timer ??= setTimeout(() => {
      this.timer = undefined
      this.draw()
    }, REFRESH_DELAY_MS)
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    for (const subscription of this.subscriptions) subscription.dispose()
  }

  private enabled(): boolean {
    return vscode.workspace.getConfiguration("opencui").get<boolean>(SETTING) !== false
  }

  private changesOf(document: vscode.TextDocument): EditorChange[] {
    const uri = document.uri.toString()
    const entry = this.enabled() ? this.pending(uri) : undefined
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

  private draw() {
    const visible = new Set<string>()
    for (const editor of vscode.window.visibleTextEditors) {
      const document = editor.document
      visible.add(document.uri.toString())
      const added: vscode.Range[] = []
      const replaced: vscode.Range[] = []
      const removed: vscode.Range[] = []
      for (const change of this.changesOf(document)) {
        if (!change.count) {
          removed.push(new vscode.Range(change.line, 0, change.line, 0))
          continue
        }
        const first = change.removed ? change.line + 1 : change.line
        if (change.removed) replaced.push(new vscode.Range(change.line, 0, change.line, 0))
        if (first < change.line + change.count) added.push(new vscode.Range(first, 0, change.line + change.count - 1, 0))
      }
      // Every call crosses to the window's process, so an editor is told only
      // when something changed. Its text counts: the editor moves and widens
      // the ranges it holds as the text is edited, out of the review's sight,
      // so after an edit the marks are set again even when they read the same.
      const ranges = [added, replaced, removed].map((list) => list.map((range) => `${range.start.line}-${range.end.line}`).join(",")).join("|")
      const signature = ranges === "||" ? "" : `${document.version}:${ranges}`
      if ((this.drawn.get(editor) ?? "") === signature) continue
      this.drawn.set(editor, signature)
      editor.setDecorations(this.added, added)
      editor.setDecorations(this.replaced, replaced)
      editor.setDecorations(this.removed, removed)
    }
    for (const uri of this.computed.keys()) if (!visible.has(uri)) this.computed.delete(uri)
  }

  private hover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
    const change = changeAtLine(this.changesOf(document), position.line)
    if (!change?.removed) return undefined
    const preview = removedPreview(change.removed, HOVER_LINES)
    const text = new vscode.MarkdownString()
    text.appendMarkdown(`**Removed by opencode** · ${preview.lines} ${preview.lines === 1 ? "line" : "lines"}`)
    text.appendCodeblock(preview.text, document.languageId)
    if (preview.more) text.appendMarkdown(`… ${preview.more} more ${preview.more === 1 ? "line" : "lines"}`)
    return new vscode.Hover(text)
  }
}
