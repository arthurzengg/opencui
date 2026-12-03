import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import { ReviewBaselines } from "../../src/review/baselines"
import { BeforeDocuments, REVIEW_SCHEME } from "../../src/review/before-documents"
import { editorChanges } from "../../src/review/editor-changes"
import { workspaceFiles } from "../../src/review/workspace-files"

// What the diff editor shows for a before-copy, and that an open one follows
// the review, are the window's doing (#816). The command belongs to the
// extension under test and its own review, so this test builds a review of
// its own and opens the same documents.
suite("Review diff in a real editor", () => {
  let dir = ""
  const disposables: vscode.Disposable[] = []
  const until = async (what: string, done: () => boolean) => {
    for (let waited = 0; waited < 10_000; waited += 50) {
      if (done()) return
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.fail(`timed out: ${what}`)
  }
  // The agent rewrote the second line and removed two lines further down.
  const before = "first\nold second\nthird\ngone one\ngone two\nlast\n"
  const after = "first\nnew second\nthird\nlast\n"

  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencui-diff-"))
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

  test("the diff shows a file beside its before-copy, at the change, and follows the review", async function () {
    this.timeout(30_000)
    // A name a URI has to escape, since the before-copy carries the file's URI inside its own.
    const doc = await fileOf("my notes #1 & more.ts", after)
    const uri = doc.uri.toString()
    let documents: BeforeDocuments | undefined
    const review = new ReviewBaselines(workspaceFiles(), () => documents?.refresh())
    review.load([{ uri, path: "notes", before, after }])
    documents = new BeforeDocuments((target) => review.beforeOf(target))
    disposables.push(documents)

    await documents.open(review.pending(uri)!, 3)
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab!
    assert.strictEqual(tab.label, "my notes #1 & more.ts (changes by opencode)")
    assert.ok(tab.input instanceof vscode.TabInputTextDiff)
    assert.strictEqual(tab.input.modified.toString(), uri)
    assert.strictEqual(tab.input.original.scheme, REVIEW_SCHEME)
    const original = tab.input.original.toString()
    const left = () => vscode.workspace.textDocuments.find((open) => open.uri.toString() === original)
    await until("the before-copy to open", () => left() !== undefined)
    assert.strictEqual(left()!.getText(), before)
    // Named as the file is, so it is highlighted as the same language.
    assert.strictEqual(left()!.languageId, doc.languageId)
    // The line asked for, on the side that is the file.
    await until("the file's side to have the cursor", () => vscode.window.activeTextEditor?.document.uri.toString() === uri)
    assert.strictEqual(vscode.window.activeTextEditor!.selection.active.line, 3)

    // One change kept: it leaves the diff, the other stays.
    const [rewrite] = editorChanges(before, after)
    await review.keepChange(uri, rewrite!)
    await until("the open before-copy to take the kept change", () => left()!.getText() === "first\nnew second\nthird\ngone one\ngone two\nlast\n")
    await review.keep("notes")
    await until("the open before-copy to read as the kept file", () => left()!.getText() === after)
  })

  test("a deleted file's diff shows what it held, against nothing", async function () {
    this.timeout(30_000)
    const gone = vscode.Uri.file(path.join(dir, "doomed.txt")).toString()
    const documents = new BeforeDocuments((target) => (target === gone ? "was here\n" : undefined))
    disposables.push(documents)
    await documents.open({ uri: gone, before: "was here\n", after: null })
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab!
    assert.strictEqual(tab.label, "doomed.txt (deleted by opencode)")
    assert.ok(tab.input instanceof vscode.TabInputTextDiff)
    const sides = [tab.input.original, tab.input.modified].map((side) => side.toString())
    await until("both sides to open", () => sides.every((side) => vscode.workspace.textDocuments.some((open) => open.uri.toString() === side)))
    assert.deepStrictEqual(sides.map((side) => vscode.workspace.textDocuments.find((open) => open.uri.toString() === side)!.getText()), ["was here\n", ""])
  })
})
