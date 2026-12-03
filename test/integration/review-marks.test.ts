import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import { DocumentChanges } from "../../src/review/document-changes"
import { EditorMarks } from "../../src/review/editor-marks"

// An editor does not say which decorations it carries, so what the marks draw
// is tested against a stub (test/host/review-editor-marks.test.ts). What a
// real editor can answer is the hover it would show (#811).
suite("Review marks in a real editor", () => {
  let dir = ""
  let marks: EditorMarks | undefined

  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencui-marks-"))
  })
  teardown(async () => {
    marks?.dispose()
    await vscode.commands.executeCommand("workbench.action.closeAllEditors")
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test("the hover on a change shows the lines it removed", async () => {
    const before = "first\nold second\nold third\nfourth\n"
    fs.writeFileSync(path.join(dir, "changed.txt"), "first\nnew second\nfourth\n")
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(dir, "changed.txt")))
    await vscode.window.showTextDocument(doc)
    marks = new EditorMarks(new DocumentChanges((uri) => (uri === doc.uri.toString() ? { before } : undefined)))
    marks.refresh()
    const hoverAt = async (line: number) => {
      const hovers = await vscode.commands.executeCommand<vscode.Hover[]>("vscode.executeHoverProvider", doc.uri, new vscode.Position(line, 1))
      return hovers.flatMap((hover) => hover.contents).map((content) => (typeof content === "string" ? content : content.value))
    }
    assert.deepStrictEqual(await hoverAt(1), ["**Removed by opencode** · 2 lines\n```plaintext\nold second\nold third\n```\n"])
    assert.deepStrictEqual(await hoverAt(2), [])
  })
})
