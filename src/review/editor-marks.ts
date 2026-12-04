import * as vscode from "vscode"
import { SHOW_IN_EDITOR, type DocumentChanges } from "./document-changes"
import { changeAtLine, removedPreview } from "./editor-changes"

const REFRESH_DELAY_MS = 30
const HOVER_LINES = 30

/**
 * The colours a theme gives added and deleted lines in the gutter. A gutter
 * icon cannot take a theme colour and an extension cannot read one, so the
 * panel's webview, which has the theme as CSS variables, reports them (#821).
 */
export type GutterColors = { added: string; removed: string }

// Until the webview has reported: Dark 2026 and Light 2026, the default themes.
const DARK: GutterColors = { added: "#72C892", removed: "#F28772" }
const LIGHT: GutterColors = { added: "#587C0C", removed: "#AD0707" }

// A colour as VS Code writes one into a webview's variables.
const COLOR = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\))$/i

/** What a webview reported, when both are colours: they are written into an SVG. */
export function gutterColors(reported: { added?: unknown; removed?: unknown }): GutterColors | undefined {
  const { added, removed } = reported
  return typeof added === "string" && typeof removed === "string" && COLOR.test(added) && COLOR.test(removed) ? { added, removed } : undefined
}

const bar = (colors: GutterColors) => `<rect x="6" y="0" width="3" height="16" fill="${colors.added}"/>`
const notch = (colors: GutterColors) => `<path d="M3 0h9L7.5 6z" fill="${colors.removed}"/>`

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
 */
export class EditorMarks implements vscode.Disposable {
  private added!: vscode.TextEditorDecorationType
  /** The first line of a change that also removed lines. */
  private replaced!: vscode.TextEditorDecorationType
  private removed!: vscode.TextEditorDecorationType
  private colors?: GutterColors
  private readonly subscriptions: vscode.Disposable[]
  private drawn = new WeakMap<vscode.TextEditor, string>()
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly changes: DocumentChanges) {
    this.createMarks()
    this.subscriptions = [
      vscode.window.onDidChangeVisibleTextEditors(() => this.refresh()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(SHOW_IN_EDITOR)) this.refresh()
      }),
      vscode.languages.registerHoverProvider("*", { provideHover: (document, position) => this.hover(document, position) }),
    ]
  }

  private createMarks() {
    const colors = this.colors
    const gutter = (shapes: (colors: GutterColors) => string) =>
      colors ? { gutterIconPath: icon(shapes(colors)) } : { dark: { gutterIconPath: icon(shapes(DARK)) }, light: { gutterIconPath: icon(shapes(LIGHT)) } }
    const lines = {
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor("diffEditor.insertedLineBackground"),
      // A high contrast theme has no such background. It outlines inserted
      // text instead, in a colour no other theme sets, and a colour a theme
      // does not set draws nothing.
      borderColor: new vscode.ThemeColor("diffEditor.insertedTextBorder"),
      borderStyle: "dashed",
      borderWidth: "1px",
      overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.addedForeground"),
      overviewRulerLane: vscode.OverviewRulerLane.Left,
      gutterIconSize: "contain",
    }
    this.added = vscode.window.createTextEditorDecorationType({ ...lines, ...gutter(bar) })
    this.replaced = vscode.window.createTextEditorDecorationType({ ...lines, ...gutter((colors) => bar(colors) + notch(colors)) })
    this.removed = vscode.window.createTextEditorDecorationType({
      overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.deletedForeground"),
      overviewRulerLane: vscode.OverviewRulerLane.Left,
      gutterIconSize: "contain",
      ...gutter(notch),
    })
  }

  /** The theme's gutter colours, as the webview read them. The marks are made again in them. */
  setGutterColors(colors: GutterColors) {
    if (this.colors?.added === colors.added && this.colors.removed === colors.removed) return
    this.colors = colors
    const old = [this.added, this.replaced, this.removed]
    this.createMarks()
    // Drawn in the new marks before the old ones go, so no line is bare in between.
    this.drawn = new WeakMap()
    this.draw()
    for (const mark of old) mark.dispose()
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
    for (const disposable of [this.added, this.replaced, this.removed, ...this.subscriptions]) disposable.dispose()
  }

  private draw() {
    const visible = new Set<string>()
    for (const editor of vscode.window.visibleTextEditors) {
      const document = editor.document
      visible.add(document.uri.toString())
      const added: vscode.Range[] = []
      const replaced: vscode.Range[] = []
      const removed: vscode.Range[] = []
      for (const change of this.changes.of(document)) {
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
    this.changes.keepOnly(visible)
  }

  private hover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
    const change = changeAtLine(this.changes.of(document), position.line)
    if (!change?.removed) return undefined
    const preview = removedPreview(change.removed, HOVER_LINES)
    const text = new vscode.MarkdownString()
    text.appendMarkdown(`**Removed by opencode** · ${preview.lines} ${preview.lines === 1 ? "line" : "lines"}`)
    text.appendCodeblock(preview.text, document.languageId)
    if (preview.more) text.appendMarkdown(`… ${preview.more} more ${preview.more === 1 ? "line" : "lines"}`)
    return new vscode.Hover(text)
  }
}
