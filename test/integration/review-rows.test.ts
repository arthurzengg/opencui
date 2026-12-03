import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import { ReviewBaselines } from "../../src/review/baselines"
import { DocumentChanges } from "../../src/review/document-changes"
import type { EditorChange } from "../../src/review/editor-changes"
import { EditorRows, KEEP_CHANGE, UNDO_CHANGE } from "../../src/review/editor-rows"
import { workspaceFiles } from "../../src/review/workspace-files"

// What a row's click does to a document, its file and the review can only be
// seen where an edit is announced, saved and reported back (#814). The rows'
// commands belong to the extension under test and its own review, so a row is
// read here and handed to this test's review directly.
suite("Review rows in a real editor", () => {
  let dir = ""
  const disposables: vscode.Disposable[] = []
  const settled = () => new Promise((resolve) => setTimeout(resolve, 150))

  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencui-rows-"))
  })
  teardown(async () => {
    for (const disposable of disposables.splice(0)) disposable.dispose()
    await vscode.commands.executeCommand("workbench.action.closeAllEditors")
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test("Undo from a row puts one change back and leaves the review's before-copy alone", async function () {
    this.timeout(30_000)
    // The agent rewrote the second line and removed two lines further down.
    const before = "first\nold second\nthird\ngone one\ngone two\nlast\n"
    const after = "first\nnew second\nthird\nlast\n"
    const file = path.join(dir, "changed.txt")
    fs.writeFileSync(file, after)
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file))
    await vscode.window.showTextDocument(doc)
    const uri = doc.uri.toString()

    let rows: EditorRows | undefined
    const review = new ReviewBaselines(workspaceFiles(), () => rows?.refresh())
    review.load([{ uri, path: "changed.txt", before, after }])
    rows = new EditorRows(new DocumentChanges((target) => review.pending(target)), () => false)
    // As the chat view reports a document's changes between turns.
    disposables.push(
      rows,
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.document !== doc || !event.contentChanges.length) return
        const text = doc.getText()
        const changes = event.contentChanges.map((change) => ({ offset: change.rangeOffset, length: change.rangeLength, text: change.text }))
        setTimeout(() => review.documentChanged(uri, text, changes, "typed"), 0)
      }),
    )

    const drawn = async () =>
      (await vscode.commands.executeCommand<vscode.CodeLens[]>("vscode.executeCodeLensProvider", doc.uri))
        .filter((lens) => lens.command?.command === KEEP_CHANGE || lens.command?.command === UNDO_CHANGE)
        .map((lens) => ({ line: lens.range.start.line, title: lens.command!.title, command: lens.command!.command, arguments: lens.command!.arguments as [string, number, EditorChange] }))
    const first = await drawn()
    assert.deepStrictEqual(first.map((lens) => [lens.line, lens.title]), [
      [1, "$(check) Keep"],
      [1, "$(discard) Undo"],
      [3, "$(check) Keep"],
      [3, "$(discard) Undo"],
    ])

    const undoRemoval = first[3]!
    assert.deepStrictEqual(undoRemoval.arguments.slice(0, 2), [uri, doc.version])
    assert.strictEqual(await review.undoChange(uri, undoRemoval.arguments[2]), "done")
    assert.strictEqual(doc.getText(), "first\nnew second\nthird\ngone one\ngone two\nlast\n")
    assert.strictEqual(doc.isDirty, false)
    assert.strictEqual(fs.readFileSync(file, "utf8"), doc.getText())

    // The editor reported that write back like any edit. Taken for the
    // user's, it would put the two lines into the before-copy a second time
    // (#813), and typing afterwards would list a removal nobody made.
    await settled()
    assert.strictEqual(review.pending(uri)?.before, before)
    assert.deepStrictEqual((await drawn()).map((lens) => [lens.line, lens.title]), [
      [1, "$(check) Keep"],
      [1, "$(discard) Undo"],
    ])
    const typed = new vscode.WorkspaceEdit()
    typed.insert(doc.uri, new vscode.Position(0, 0), "typed by the user\n")
    await vscode.workspace.applyEdit(typed)
    await settled()
    assert.deepStrictEqual(review.rows(), [{ path: "changed.txt", kind: "updated", additions: 1, deletions: 1 }])
  })
})
