import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"
import { DocumentChanges } from "../../src/review/document-changes"
import { EditorMarks, gutterColors } from "../../src/review/editor-marks"
import { patchSides } from "../../src/review/patch-sides"
import type { TurnFileDiff } from "../../src/backend/types"

// The recorded edits turn (see review-patch-sides.test.ts): in src/sample.ts
// one line became two near the middle and two lines went near the end.
const recorded = JSON.parse(readFileSync(new URL("./recorded/v2-turn-diff.json", import.meta.url), "utf8")) as { turns: Record<string, { diff: TurnFileDiff[] }> }
const sample = patchSides(recorded.turns.edits!.diff.find((file) => file.file === "src/sample.ts")!)! as { before: string; after: string }

type Mark = { options: vscode.DecorationRenderOptions; dispose: ReturnType<typeof vi.fn> }
type Editor = { document: vscode.TextDocument; setDecorations: ReturnType<typeof vi.fn> }

function editorOf(path: string, text: () => string, version = () => 1): Editor {
  const document = { uri: vscode.Uri.file(path), languageId: "typescript", getText: text, get version() { return version() }, get lineCount() { return text().split("\n").length } }
  return { document: document as unknown as vscode.TextDocument, setDecorations: vi.fn() }
}

const svgOf = (icon: unknown) => Buffer.from(String(icon).split("base64,")[1]!, "base64").toString()
/** A mark's gutter icon: the one it has for every theme, else the one for dark themes. */
const iconOf = (mark: Mark) => svgOf(mark.options.gutterIconPath ?? mark.options.dark!.gutterIconPath)
const shapesOf = (mark: Mark) => [iconOf(mark).includes("<rect") ? "bar" : "", iconOf(mark).includes("<path") ? "notch" : ""].filter(Boolean).join("+")

/** What an editor was last told, by the shapes of each mark's gutter icon. */
function drawn(editor: Editor) {
  const lines: Record<string, Array<[number, number]>> = {}
  for (const [mark, ranges] of editor.setDecorations.mock.calls as Array<[Mark, vscode.Range[]]>) {
    lines[shapesOf(mark)] = ranges.map((range) => [range.start.line, range.end.line])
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
    vi.mocked(vscode.window.createTextEditorDecorationType).mockClear()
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

  describe("in the theme's colours (#821)", () => {
    const created = () => vi.mocked(vscode.window.createTextEditorDecorationType).mock.results.map((result) => result.value as Mark)
    const fills = (svg: string) => [...svg.matchAll(/fill="([^"]+)"/g)].map((match) => match[1])

    it("starts in the default themes' gutter colours, one set for dark themes and one for light", () => {
      const byShape = Object.fromEntries(created().map((mark) => [shapesOf(mark), mark.options]))
      expect(fills(svgOf(byShape["bar+notch"]!.dark!.gutterIconPath))).toEqual(["#72C892", "#F28772"])
      expect(fills(svgOf(byShape["bar+notch"]!.light!.gutterIconPath))).toEqual(["#587C0C", "#AD0707"])
      expect(byShape.bar!.gutterIconPath).toBeUndefined()
    })

    it("draws the marks again in the colours the webview read from the theme", () => {
      const editor = editorOf("/ws/src/sample.ts", () => sample.after)
      window.visibleTextEditors = [editor]
      refresh()
      const first = created()
      editor.setDecorations.mockClear()

      marks.setGutterColors({ added: "#2ea043", removed: "rgba(248, 81, 73, 0.8)" })
      const second = created().slice(first.length)
      expect(second.map((mark) => fills(iconOf(mark)))).toEqual([["#2ea043"], ["#2ea043", "rgba(248, 81, 73, 0.8)"], ["rgba(248, 81, 73, 0.8)"]])
      expect(second.every((mark) => mark.options.dark === undefined && mark.options.light === undefined)).toBe(true)
      // The lines carry the new marks before the old ones are let go.
      expect(drawn(editor)).toEqual({ "bar+notch": [[9, 9]], bar: [[10, 10]], notch: [[18, 18]] })
      expect((editor.setDecorations.mock.calls as Array<[Mark]>).every(([mark]) => second.includes(mark))).toBe(true)
      for (const mark of first) expect(mark.dispose.mock.invocationCallOrder[0]).toBeGreaterThan(editor.setDecorations.mock.invocationCallOrder.at(-1)!)

      // The same colours again change nothing.
      marks.setGutterColors({ added: "#2ea043", removed: "rgba(248, 81, 73, 0.8)" })
      expect(created().length).toBe(first.length + second.length)
      marks.dispose()
      for (const mark of second) expect(mark.dispose).toHaveBeenCalled()
    })

    // A high contrast theme has no background for inserted lines; it outlines
    // them, in a colour only such a theme sets.
    it("outlines the written lines in the colour a high contrast theme marks inserted text with", () => {
      for (const mark of created()) {
        const lines = shapesOf(mark) !== "notch"
        expect((mark.options.borderColor as vscode.ThemeColor | undefined)?.id).toBe(lines ? "diffEditor.insertedTextBorder" : undefined)
      }
    })

    it("takes only colours from the webview", () => {
      expect(gutterColors({ added: "#72c892", removed: "rgba(242, 135, 114, 0.6)" })).toEqual({ added: "#72c892", removed: "rgba(242, 135, 114, 0.6)" })
      expect(gutterColors({ added: "#72c892" })).toBeUndefined()
      expect(gutterColors({ added: "#72c892", removed: 7 })).toBeUndefined()
      expect(gutterColors({ added: '#72c892"/><script>', removed: "#f28772" })).toBeUndefined()
      expect(gutterColors({ added: "url(https://example.com/x)", removed: "#f28772" })).toBeUndefined()
    })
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
