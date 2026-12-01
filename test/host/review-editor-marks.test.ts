import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"
import { DocumentChanges } from "../../src/review/document-changes"
import { EditorMarks } from "../../src/review/editor-marks"
import { patchSides } from "../../src/review/patch-sides"
import type { TurnFileDiff } from "../../src/backend/types"

// The recorded edits turn (see review-patch-sides.test.ts): in src/sample.ts
// one line became two near the middle and two lines went near the end.
const recorded = JSON.parse(readFileSync(new URL("./recorded/v2-turn-diff.json", import.meta.url), "utf8")) as { turns: Record<string, { diff: TurnFileDiff[] }> }
const sample = patchSides(recorded.turns.edits!.diff.find((file) => file.file === "src/sample.ts")!)! as { before: string; after: string }

type Mark = { options: vscode.DecorationRenderOptions }
type Editor = { document: vscode.TextDocument; setDecorations: ReturnType<typeof vi.fn> }

function editorOf(path: string, text: () => string, version = () => 1): Editor {
  const document = { uri: vscode.Uri.file(path), languageId: "typescript", getText: text, get version() { return version() }, get lineCount() { return text().split("\n").length } }
  return { document: document as unknown as vscode.TextDocument, setDecorations: vi.fn() }
}

/** What an editor was last told, by the shapes of each mark's gutter icon. */
function drawn(editor: Editor) {
  const lines: Record<string, Array<[number, number]>> = {}
  for (const [mark, ranges] of editor.setDecorations.mock.calls as Array<[Mark, vscode.Range[]]>) {
    const svg = Buffer.from(String(mark.options.gutterIconPath).split("base64,")[1]!, "base64").toString()
    const name = [svg.includes("<rect") ? "bar" : "", svg.includes("<path") ? "notch" : ""].filter(Boolean).join("+")
    lines[name] = ranges.map((range) => [range.start.line, range.end.line])
  }
  return lines
}

describe("the review's marks in an editor (#811)", () => {
  const window = vscode.window as unknown as { visibleTextEditors: Editor[] }
  const uri = vscode.Uri.file("/ws/src/sample.ts").toString()
  let marks: EditorMarks
  let before: string | null | undefined
  const hover = (document: vscode.TextDocument, line: number) =>
    vi.mocked(vscode.languages.registerHoverProvider).mock.calls.at(-1)![1].provideHover(document, new vscode.Position(line, 4), {} as vscode.CancellationToken) as { contents: { value: string } } | undefined
  const refresh = () => {
    marks.refresh()
    vi.advanceTimersByTime(50)
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(vscode.window.createTextEditorDecorationType).mockImplementation((options) => ({ key: "", options, dispose: vi.fn() }) as vscode.TextEditorDecorationType)
    before = sample.before
    marks = new EditorMarks(new DocumentChanges((file) => (file === uri && before !== undefined ? { before } : undefined)))
  })
  afterEach(() => {
    marks.dispose()
    window.visibleTextEditors = []
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => ({ get: vi.fn() }) as unknown as vscode.WorkspaceConfiguration)
    vi.useRealTimers()
  })

  it("highlights the lines a change wrote and marks where lines went", () => {
    const editor = editorOf("/ws/src/sample.ts", () => sample.after)
    window.visibleTextEditors = [editor]
    refresh()
    // The change that replaced a line carries the notch on its first line;
    // the two removed lines sat above line 18.
    expect(drawn(editor)).toEqual({ "bar+notch": [[9, 9]], bar: [[10, 10]], notch: [[18, 18]] })
  })

  it("draws from the document as it reads now", () => {
    let text = sample.after
    let version = 1
    const editor = editorOf("/ws/src/sample.ts", () => text, () => version)
    window.visibleTextEditors = [editor]
    refresh()
    text = `// typed by the user\n${sample.after}`
    version = 2
    // The before-copy takes the user's line too (the store mirrors it).
    before = `// typed by the user\n${sample.before}`
    refresh()
    expect(drawn(editor)).toEqual({ "bar+notch": [[10, 10]], bar: [[11, 11]], notch: [[19, 19]] })
  })

  // An editor moves and widens the ranges it holds as its text is edited, so
  // the same marks are set again after an edit.
  it("tells an editor again only when its marks or its text changed", () => {
    let version = 1
    const editor = editorOf("/ws/src/sample.ts", () => sample.after, () => version)
    const other = editorOf("/ws/src/other.ts", () => sample.after, () => version)
    window.visibleTextEditors = [editor, other]
    refresh()
    const told = editor.setDecorations.mock.calls.length
    refresh()
    expect(editor.setDecorations.mock.calls.length).toBe(told)
    version = 2
    refresh()
    expect(editor.setDecorations.mock.calls.length).toBe(told * 2)
    expect(drawn(editor)).toEqual({ "bar+notch": [[9, 9]], bar: [[10, 10]], notch: [[18, 18]] })
    expect(other.setDecorations).not.toHaveBeenCalled()
  })

  it("clears the marks once the file has nothing left to review", () => {
    const editor = editorOf("/ws/src/sample.ts", () => sample.after)
    window.visibleTextEditors = [editor]
    refresh()
    before = undefined
    refresh()
    expect(drawn(editor)).toEqual({ "bar+notch": [], bar: [], notch: [] })
  })

  it("shows what a change removed when the pointer rests on it", () => {
    const editor = editorOf("/ws/src/sample.ts", () => sample.after)
    expect(hover(editor.document, 10)!.contents.value).toBe("**Removed by opencode** · 1 line\n```\n    const total = items.length\n```")
    expect(hover(editor.document, 18)!.contents.value).toContain("2 lines\n```\n  // trailing helper\n  noop()\n```")
    expect(hover(editor.document, 12)).toBeUndefined()
    // Lines that were only added removed nothing.
    before = sample.after.replace("    log(total)\n", "")
    expect(hover(editor.document, 10)).toBeUndefined()
    // A long removal is cut, with a count of the rest.
    before = `${Array.from({ length: 35 }, (_, i) => `gone ${i}\n`).join("")}${sample.after}`
    expect(hover(editor.document, 0)!.contents.value).toMatch(/35 lines\n```\ngone 0\n[^]*gone 29\n```… 5 more lines$/)
  })

  it("draws nothing and shows no hover when the setting is off", () => {
    const editor = editorOf("/ws/src/sample.ts", () => sample.after)
    window.visibleTextEditors = [editor]
    refresh()
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => ({ get: (key: string) => (key === "review.showInEditor" ? false : undefined) }) as unknown as vscode.WorkspaceConfiguration)
    vi.mocked(vscode.workspace.onDidChangeConfiguration).mock.calls.at(-1)![0]({ affectsConfiguration: (section: string) => section === "opencui.review.showInEditor" })
    vi.advanceTimersByTime(50)
    expect(drawn(editor)).toEqual({ "bar+notch": [], bar: [], notch: [] })
    expect(hover(editor.document, 10)).toBeUndefined()
  })
})
