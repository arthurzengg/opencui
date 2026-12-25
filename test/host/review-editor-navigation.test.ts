import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"
import { OPEN_DIFF, REVIEW_SCHEME, type DiffFile } from "../../src/review/before-documents"
import { DocumentChanges } from "../../src/review/document-changes"
import { EditorNavigation, KEEP_FILE, NEXT_CHANGE, PREVIOUS_CHANGE, UNDO_FILE } from "../../src/review/editor-navigation"
import { patchSides } from "../../src/review/patch-sides"
import type { TurnFileDiff } from "../../src/backend/types"

// The recorded edits turn (see review-patch-sides.test.ts). src/sample.ts has
// a change at lines 9 to 10 and a removal above line 18; notes.md has one
// rewritten line at 2 and one at 4.
const recorded = JSON.parse(readFileSync(new URL("./recorded/v2-turn-diff.json", import.meta.url), "utf8")) as { turns: Record<string, { diff: TurnFileDiff[] }> }
const sides = (path: string) => patchSides(recorded.turns.edits!.diff.find((file) => file.file === path)!)! as { before: string; after: string }

type Editor = { document: vscode.TextDocument; selection: vscode.Selection; revealRange: ReturnType<typeof vi.fn> }
type Item = { text: string; tooltip: string; command: string; shown: boolean }

const PENDING_URIS = "opencui.review.pendingUris"
const UNDO_WAITS = "opencui.review.undoWaits"

describe("getting around the changes awaiting review (#816)", () => {
  const texts: Record<string, { before: string; after: string }> = { "/ws/src/sample.ts": sides("src/sample.ts"), "/ws/notes.md": sides("notes.md") }
  const uriOf = (path: string) => vscode.Uri.file(path).toString()
  const window = vscode.window as unknown as { activeTextEditor?: Editor }
  let navigation: EditorNavigation
  let files: DiffFile[]
  let count: number
  let undoWaits: boolean

  const documentOf = (path: string, text: string) => ({ uri: vscode.Uri.file(path), version: 1, getText: () => text }) as unknown as vscode.TextDocument
  const editorOf = (document: vscode.TextDocument, line = 0): Editor => ({ document, selection: new vscode.Selection(new vscode.Position(line, 0), new vscode.Position(line, 0)), revealRange: vi.fn() })
  const item = () => vi.mocked(vscode.window.createStatusBarItem).mock.results.at(-1)!.value as unknown as Item
  const contexts = () => vi.mocked(vscode.commands.executeCommand).mock.calls.filter(([command]) => command === "setContext").map(([, key, value]) => [key, value])
  const fileOf = (path: string): DiffFile => ({ uri: uriOf(path), before: texts[path]?.before ?? null, after: texts[path]?.after ?? null })
  /** A deleted file's diff, opened: its empty side is the active editor. */
  const diffs = { open: vi.fn(async (file: DiffFile) => void (window.activeTextEditor = editorOf({ uri: vscode.Uri.from({ scheme: REVIEW_SCHEME, path: "/gone", query: `absent=${file.uri}` }) } as vscode.TextDocument))) }
  /** Where the cursor is: the file and the line, or the diff that is open. */
  const where = () => {
    const { document, selection } = window.activeTextEditor!
    return document.uri.scheme === REVIEW_SCHEME ? `diff of ${diffs.open.mock.calls.at(-1)![0].uri.replace("file:///ws/", "")}` : `${document.uri.fsPath.replace("/ws/", "")} ${selection.active.line}`
  }
  const go = async (direction: 1 | -1) => {
    await navigation.go(direction)
    return where()
  }

  beforeEach(() => {
    vi.mocked(vscode.commands.executeCommand).mockClear()
    vi.mocked(vscode.window.setStatusBarMessage).mockClear()
    vi.mocked(vscode.workspace.openTextDocument).mockImplementation((async (uri: vscode.Uri) => {
      if (!(uri.fsPath in texts)) throw new Error("no such file")
      return documentOf(uri.fsPath, texts[uri.fsPath]!.after)
    }) as unknown as typeof vscode.workspace.openTextDocument)
    // Showing a document makes its editor the active one.
    vi.mocked(vscode.window.showTextDocument).mockImplementation((async (document: vscode.TextDocument) => (window.activeTextEditor = editorOf(document))) as unknown as typeof vscode.window.showTextDocument)
    diffs.open.mockClear()
    files = Object.keys(texts).map(fileOf)
    count = 4
    undoWaits = false
    const changes = new DocumentChanges((uri) => {
      const path = Object.keys(texts).find((candidate) => uriOf(candidate) === uri)
      return path ? { before: texts[path]!.before } : undefined
    })
    navigation = new EditorNavigation(changes, { files: () => files, changeCount: () => count, undoWaits: () => undoWaits }, diffs)
  })
  afterEach(() => {
    navigation.dispose()
    window.activeTextEditor = undefined
    vi.mocked(vscode.workspace.openTextDocument).mockReset()
    vi.mocked(vscode.window.showTextDocument).mockReset()
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => ({ get: vi.fn() }) as unknown as vscode.WorkspaceConfiguration)
  })

  it("counts the changes in the status bar while there are some, and goes to the next on a click", () => {
    expect([item().text, item().shown, item().command]).toEqual(["$(diff) 4 changes to review", true, NEXT_CHANGE])
    expect(item().tooltip).toBe("4 changes by opencode await review. Click to go to the next one.")
    count = 1
    navigation.refresh()
    expect([item().text, item().tooltip]).toEqual(["$(diff) 1 change to review", "1 change by opencode awaits review. Click to go to the next one."])
    count = 0
    files = []
    navigation.refresh()
    expect(item().shown).toBe(false)
  })

  // The editor title's buttons show where `resource in opencui.review.pendingUris`.
  it("tells the window which files are under review and when Undo waits, each only when it changed", () => {
    expect(contexts()).toEqual([[PENDING_URIS, files.map((file) => file.uri)]])
    navigation.refresh()
    expect(contexts()).toHaveLength(1)
    // A deleted file has no editor whose title could show them.
    files = [files[0]!, { uri: uriOf("/ws/gone.txt"), before: "was here\n", after: null }]
    undoWaits = true
    navigation.refresh()
    expect(contexts().slice(1)).toEqual([[PENDING_URIS, [files[0]!.uri]], [UNDO_WAITS, true]])
    // Nothing is left behind for a window whose review is gone.
    navigation.dispose()
    expect(contexts().slice(3)).toEqual([[PENDING_URIS, []], [UNDO_WAITS, false]])
  })

  it("steps through a file's changes, then the next file's, and round to the first", async () => {
    window.activeTextEditor = editorOf(documentOf("/ws/src/sample.ts", texts["/ws/src/sample.ts"]!.after))
    expect(await go(1)).toBe("src/sample.ts 9")
    // The whole change is brought into view, not its first line alone.
    const [shown, how] = window.activeTextEditor!.revealRange.mock.calls.at(-1)! as [vscode.Range, number]
    expect([shown.start.line, shown.end.line, how]).toEqual([9, 10, vscode.TextEditorRevealType.InCenterIfOutsideViewport])
    expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
    expect([await go(1), await go(1), await go(1), await go(1)]).toEqual(["src/sample.ts 18", "notes.md 2", "notes.md 4", "src/sample.ts 9"])
    // Back from a file's first change: the last change of the file before it.
    expect([await go(-1), await go(-1), await go(-1)]).toEqual(["notes.md 4", "notes.md 2", "src/sample.ts 18"])
    // The only file under review comes round to its own first change.
    files = [files[0]!]
    expect(await go(1)).toBe("src/sample.ts 9")
  })

  it("starts at the first change from a file outside the review, and at the last going back", async () => {
    const outside = () => (window.activeTextEditor = editorOf(documentOf("/ws/README.md", "# Readme\n"), 3))
    outside()
    expect(await go(1)).toBe("src/sample.ts 9")
    outside()
    expect(await go(-1)).toBe("notes.md 4")
    // A file that went away since the review last looked is passed over.
    files = [{ uri: uriOf("/ws/moved-away.ts"), before: "old\n", after: "new\n" }, ...files]
    window.activeTextEditor = undefined
    expect(await go(1)).toBe("src/sample.ts 9")
  })

  // Every file the count includes is a stop, or a click on the count could end short of it.
  it("stops at a deleted file by opening its diff, and at a created file with no line to point at", async () => {
    texts["/ws/empty.txt"] = { before: null as unknown as string, after: "" }
    try {
      const gone = { uri: uriOf("/ws/gone.txt"), before: "was here\n", after: null }
      files = [fileOf("/ws/src/sample.ts"), gone, fileOf("/ws/empty.txt"), fileOf("/ws/notes.md")]
      window.activeTextEditor = editorOf(documentOf("/ws/src/sample.ts", texts["/ws/src/sample.ts"]!.after), 18)
      expect(await go(1)).toBe("diff of gone.txt")
      expect(diffs.open).toHaveBeenCalledWith(gone)
      // The diff's side stands for the deleted file, so the walk goes on from it.
      expect(await go(1)).toBe("empty.txt 0")
      expect(window.activeTextEditor!.revealRange).not.toHaveBeenCalled()
      expect(await go(1)).toBe("notes.md 2")
      expect([await go(-1), await go(-1), await go(-1)]).toEqual(["empty.txt 0", "diff of gone.txt", "src/sample.ts 18"])
    } finally {
      delete texts["/ws/empty.txt"]
    }
  })

  it("shows nothing and goes nowhere with the setting off, and says there is nothing to review", async () => {
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => ({ get: (key: string) => (key === "review.showInEditor" ? false : undefined) }) as unknown as vscode.WorkspaceConfiguration)
    vi.mocked(vscode.workspace.onDidChangeConfiguration).mock.calls.at(-1)![0]({ affectsConfiguration: (section: string) => section === "opencui.review.showInEditor" })
    expect(item().shown).toBe(false)
    expect(contexts().at(-1)).toEqual([PENDING_URIS, []])
    await navigation.go(1)
    expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled()
    expect(vscode.window.setStatusBarMessage).toHaveBeenCalledWith("OpenCode Panel: no changes to review.", 4000)
  })

  // A key the manifest spells differently hides every button and no other test would see it.
  it("is read by the manifest under the names it sets", () => {
    type Entry = { command: string; when?: string; group?: string; key?: string }
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      contributes: { commands: Array<{ command: string; enablement?: string }>; menus: Record<string, Entry[]>; keybindings: Entry[] }
    }
    const { commands, menus, keybindings } = manifest.contributes
    const ours = [KEEP_FILE, UNDO_FILE, PREVIOUS_CHANGE, NEXT_CHANGE, OPEN_DIFF]
    expect(commands.map((entry) => entry.command)).toEqual(expect.arrayContaining(ours))
    // Four buttons and, in the title's menu, the diff; none in a diff editor.
    const title = menus["editor/title"]!
    expect(title.map((entry) => entry.command)).toEqual(ours)
    expect(title.every((entry) => entry.when === `resource in ${PENDING_URIS} && !isInDiffEditor`)).toBe(true)
    // The buttons sit side by side: VS Code's own take whole numbers, and equal ones are ordered by title.
    expect(title.map((entry) => entry.group)).toEqual(["navigation@0.1", "navigation@0.2", "navigation@0.3", "navigation@0.4", "opencui"])
    expect(commands.find((entry) => entry.command === UNDO_FILE)!.enablement).toBe(`!${UNDO_WAITS}`)
    // Run by name, the file commands are offered only where they would act.
    expect(menus.commandPalette!.filter((entry) => ours.includes(entry.command)).map((entry) => [entry.command, entry.when])).toEqual([OPEN_DIFF, KEEP_FILE, UNDO_FILE].map((command) => [command, `resource in ${PENDING_URIS}`]))
    expect(keybindings.filter((entry) => ours.includes(entry.command)).map((entry) => [entry.command, entry.key, entry.when])).toEqual([
      [NEXT_CHANGE, "alt+f5", `editorTextFocus && !isInDiffEditor && resource in ${PENDING_URIS}`],
      [PREVIOUS_CHANGE, "shift+alt+f5", `editorTextFocus && !isInDiffEditor && resource in ${PENDING_URIS}`],
    ])
  })
})
