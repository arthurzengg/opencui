import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"
import { DocumentChanges } from "../../src/review/document-changes"
import { editorChanges } from "../../src/review/editor-changes"
import { OPEN_DIFF } from "../../src/review/before-documents"
import { EditorRows, KEEP_CHANGE, UNDO_CHANGE } from "../../src/review/editor-rows"
import { patchSides } from "../../src/review/patch-sides"
import type { TurnFileDiff } from "../../src/backend/types"

// The recorded edits turn (see review-patch-sides.test.ts): in src/sample.ts
// one line became two near the middle and two lines went near the end.
const recorded = JSON.parse(readFileSync(new URL("./recorded/v2-turn-diff.json", import.meta.url), "utf8")) as { turns: Record<string, { diff: TurnFileDiff[] }> }
const sample = patchSides(recorded.turns.edits!.diff.find((file) => file.file === "src/sample.ts")!)! as { before: string; after: string }

describe("the Keep / Undo row above a change in an editor (#814)", () => {
  const uri = vscode.Uri.file("/ws/src/sample.ts").toString()
  const document = { uri: vscode.Uri.file("/ws/src/sample.ts"), version: 7, getText: () => sample.after } as unknown as vscode.TextDocument
  let rows: EditorRows
  let before: string | null | undefined
  let undoWaits = false
  const provider = () => vi.mocked(vscode.languages.registerCodeLensProvider).mock.calls.at(-1)![1]
  /** Each lens as [line, title, command, arguments]. */
  const drawn = () =>
    (provider().provideCodeLenses(document, {} as vscode.CancellationToken) as vscode.CodeLens[]).map((lens) => [lens.range.start.line, lens.command!.title, lens.command!.command, lens.command!.arguments])

  beforeEach(() => {
    before = sample.before
    undoWaits = false
    rows = new EditorRows(new DocumentChanges((file) => (file === uri && before !== undefined ? { before } : undefined)), () => undoWaits)
  })
  afterEach(() => {
    rows.dispose()
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => ({ get: vi.fn() }) as unknown as vscode.WorkspaceConfiguration)
  })

  it("puts Keep and Undo above each change, each naming the text it was drawn on", () => {
    const [rewrite, removal] = editorChanges(sample.before, sample.after)
    expect(drawn()).toEqual([
      [9, "$(check) Keep", KEEP_CHANGE, [uri, 7, rewrite]],
      [9, "$(discard) Undo", UNDO_CHANGE, [uri, 7, rewrite]],
      // What the change removed opens in the file's diff, at the change (#816).
      [9, "$(diff) 1 line removed", OPEN_DIFF, [uri, 9]],
      // The removal's row sits above the line the removed text sat above.
      [18, "$(check) Keep", KEEP_CHANGE, [uri, 7, removal]],
      [18, "$(discard) Undo", UNDO_CHANGE, [uri, 7, removal]],
      [18, "$(diff) 2 lines removed", OPEN_DIFF, [uri, 18]],
    ])
  })

  it("names no removed lines on a change that only added some", () => {
    before = sample.after.replace("    log(total)\n", "")
    expect(drawn().map(([, title]) => title)).toEqual(["$(check) Keep", "$(discard) Undo"])
  })

  it("shows Undo as words with nothing to click while the agent works", () => {
    undoWaits = true
    expect(drawn().filter(([, , command]) => command !== OPEN_DIFF).map(([, title, command, args]) => [title, command, args])).toEqual([
      ["$(check) Keep", KEEP_CHANGE, expect.any(Array)],
      ["Undo when opencode finishes", "", undefined],
      ["$(check) Keep", KEEP_CHANGE, expect.any(Array)],
      ["Undo when opencode finishes", "", undefined],
    ])
  })

  it("says that Undo of a file the agent created deletes it", () => {
    before = null
    const lenses = provider().provideCodeLenses(document, {} as vscode.CancellationToken) as vscode.CodeLens[]
    expect(lenses.map((lens) => [lens.range.start.line, lens.command!.tooltip])).toEqual([
      [0, "Keep this file"],
      [0, "Delete this file, which opencode created"],
    ])
  })

  it("has the editor ask again when the review or the setting changes, and draws nothing with the setting off", () => {
    const asked = vi.fn()
    provider().onDidChangeCodeLenses!(asked)
    rows.refresh()
    expect(asked).toHaveBeenCalledTimes(1)
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => ({ get: (key: string) => (key === "review.showInEditor" ? false : undefined) }) as unknown as vscode.WorkspaceConfiguration)
    vi.mocked(vscode.workspace.onDidChangeConfiguration).mock.calls.at(-1)![0]({ affectsConfiguration: (section: string) => section === "opencui.review.showInEditor" })
    expect(asked).toHaveBeenCalledTimes(2)
    expect(drawn()).toEqual([])
  })
})
