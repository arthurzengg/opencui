import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import { ReviewBaselines } from "../../src/review/baselines"
import { BeforeDocuments, REVIEW_SCHEME } from "../../src/review/before-documents"
import { DocumentChanges } from "../../src/review/document-changes"
import { EditorNavigation } from "../../src/review/editor-navigation"
import { workspaceFiles } from "../../src/review/workspace-files"

// Where a step to the next change lands, and that it opens the next file, are
// the window's doing (#816). The commands belong to the extension under test
// and its own review, so this test builds a review of its own.
suite("Review navigation in a real editor", () => {
  let dir = ""
  const disposables: vscode.Disposable[] = []
  // The agent rewrote the second line and removed two lines further down.
  const before = "first\nold second\nthird\ngone one\ngone two\nlast\n"
  const after = "first\nnew second\nthird\nlast\n"

  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencui-nav-"))
  })
  teardown(async () => {
    for (const disposable of disposables.splice(0)) disposable.dispose()
    await vscode.commands.executeCommand("workbench.action.closeAllEditors")
    fs.rmSync(dir, { recursive: true, force: true })
  })

  async function fileOf(name: string, text: string) {
    const file = path.join(dir, name)
    fs.writeFileSync(file, text)
    return vscode.workspace.openTextDocument(vscode.Uri.file(file))
  }

  test("next and previous go through every file under review, a deleted one by its diff", async function () {
    this.timeout(30_000)
    const first = await fileOf("a.txt", after)
    const second = await fileOf("b.txt", "one\ntwo, rewritten\nthree\n")
    const gone = vscode.Uri.file(path.join(dir, "gone.txt")).toString()
    const review = new ReviewBaselines(workspaceFiles(), () => {})
    review.load([
      { uri: first.uri.toString(), path: "a.txt", before, after },
      { uri: gone, path: "gone.txt", before: "was here\n", after: null },
      { uri: second.uri.toString(), path: "b.txt", before: "one\ntwo\nthree\n", after: second.getText() },
    ])
    const documents = new BeforeDocuments((target) => review.beforeOf(target))
    const navigation = new EditorNavigation(
      new DocumentChanges((target) => review.pending(target)),
      { files: () => review.pendingEntries(), changeCount: () => review.changeCount(), undoWaits: () => false },
      documents,
    )
    disposables.push(documents, navigation)
    await vscode.window.showTextDocument(first)
    const active = () => vscode.window.activeTextEditor!
    const go = async (direction: 1 | -1) => {
      const from = active().document.uri.toString()
      const line = active().selection.active.line
      await navigation.go(direction)
      // A diff's editor becomes the active one a moment after the command returns.
      for (let waited = 0; waited < 5000 && active().document.uri.toString() === from && active().selection.active.line === line; waited += 25) await new Promise((resolve) => setTimeout(resolve, 25))
      return active().document.uri.scheme === REVIEW_SCHEME ? vscode.window.tabGroups.activeTabGroup.activeTab!.label : `${path.basename(active().document.fileName)} ${active().selection.active.line}`
    }
    // a.txt: the rewritten line 1, and the removal above line 3.
    assert.deepStrictEqual([await go(1), await go(1), await go(1), await go(1), await go(1)], ["a.txt 1", "a.txt 3", "gone.txt (deleted by opencode)", "b.txt 1", "a.txt 1"])
    assert.deepStrictEqual([await go(-1), await go(-1), await go(-1)], ["b.txt 1", "gone.txt (deleted by opencode)", "a.txt 3"])
    // The line gone to is on screen.
    const [visible] = active().visibleRanges
    assert.ok(visible!.start.line <= 3 && visible!.end.line >= 3)
  })
})
