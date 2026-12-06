import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import { ReviewBaselines } from "../../src/review/baselines"
import { TypedChanges } from "../../src/review/typed-changes"
import { workspaceFiles } from "../../src/review/workspace-files"

// The review writes users' files through this adapter (#809), and only a real
// editor has documents, saves and reloads to write through.
suite("Review file access in a real editor", () => {
  const files = workspaceFiles()
  let dir = ""
  const at = (name: string) => path.join(dir, name)
  const uriOf = (name: string) => vscode.Uri.file(at(name)).toString()

  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencui-review-"))
  })
  teardown(async () => {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors")
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test("reads a closed file from disk and a missing one as absent", async () => {
    fs.writeFileSync(at("crlf.txt"), "one\r\ntwo\r\n")
    assert.strictEqual(await files.read(uriOf("crlf.txt")), "one\r\ntwo\r\n")
    assert.strictEqual(await files.read(uriOf("missing.txt")), null)
  })

  test("does not take a file in another encoding for text", async () => {
    fs.writeFileSync(at("latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]))
    assert.strictEqual(await files.read(uriOf("latin1.txt")), undefined)
  })

  test("an open document's unsaved text stands for the file", async () => {
    fs.writeFileSync(at("open.txt"), "saved\n")
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(at("open.txt")))
    const edit = new vscode.WorkspaceEdit()
    edit.insert(doc.uri, new vscode.Position(0, 0), "un")
    await vscode.workspace.applyEdit(edit)
    assert.strictEqual(await files.read(uriOf("open.txt")), "unsaved\n")
  })

  // The agent and a revert write the disk, and an editor shows the old text
  // for a moment after (#819); one outside the workspace for much longer.
  test("reads a saved document from the disk, ahead of its editor", async () => {
    fs.writeFileSync(at("saved.txt"), "as the editor has it\n")
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(at("saved.txt")))
    await vscode.window.showTextDocument(doc)
    fs.writeFileSync(at("saved.txt"), "written behind the editor\n")
    assert.strictEqual(await files.read(uriOf("saved.txt")), "written behind the editor\n")
  })

  test("reads a deleted file as absent although its tab still holds the text", async () => {
    fs.writeFileSync(at("doomed.txt"), "still in the tab\n")
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(at("doomed.txt")))
    await vscode.window.showTextDocument(doc)
    fs.rmSync(at("doomed.txt"))
    assert.strictEqual(await files.read(uriOf("doomed.txt")), null)
    assert.strictEqual(doc.getText(), "still in the tab\n")
  })

  const rewrites: Array<[string, string, string]> = [
    ["CRLF line endings", "one\r\ntwo\r\nthree\r\n", "one\r\ntwo changed\r\nthree\r\nfour\r\n"],
    ["a missing final newline", "alpha\nbeta", "alpha\nbeta changed\n"],
    ["an emptied file", "gone\n", ""],
  ]
  for (const [name, before, after] of rewrites) {
    test(`rewrites a file back and saves it: ${name}`, async () => {
      fs.writeFileSync(at("file.txt"), after)
      assert.strictEqual(await files.rewrite(uriOf("file.txt"), after, before), true)
      assert.strictEqual(fs.readFileSync(at("file.txt"), "utf8"), before)
    })
  }

  test("writes nothing to a file that is not what it was told", async () => {
    fs.writeFileSync(at("moved.txt"), "what is really there\n")
    assert.strictEqual(await files.rewrite(uriOf("moved.txt"), "what the review last saw\n", "before\n"), false)
    assert.strictEqual(fs.readFileSync(at("moved.txt"), "utf8"), "what is really there\n")
  })

  test("creates only a file that is not there, in a folder that may be gone too", async () => {
    assert.strictEqual(await files.create(uriOf("deep/er/restored.txt"), "back\n"), true)
    assert.strictEqual(fs.readFileSync(at("deep/er/restored.txt"), "utf8"), "back\n")
    assert.strictEqual(await files.create(uriOf("deep/er/restored.txt"), "again\n"), false)
    assert.strictEqual(fs.readFileSync(at("deep/er/restored.txt"), "utf8"), "back\n")
  })

  test("removes a file", async () => {
    fs.writeFileSync(at("created.txt"), "new\n")
    assert.strictEqual(await files.remove(uriOf("created.txt")), true)
    assert.strictEqual(fs.existsSync(at("created.txt")), false)
  })

  // VS Code holds 50 documents open on an extension's behalf and lets the
  // oldest go; an edit to a document it let go is refused. A card's Undo all
  // once asked for every file at the same moment (#822).
  test("undoes more files at once than VS Code keeps documents open for an extension", async function () {
    this.timeout(120_000)
    const names = Array.from({ length: 80 }, (_, i) => `many-${i}.txt`)
    const before = (name: string) => `${name}\nfirst\nsecond\nthird\n`
    const after = (name: string) => `${name}\nfirst\nrewritten\nthird\nadded\n`
    for (const name of names) fs.writeFileSync(at(name), after(name))
    const review = new ReviewBaselines(files, () => {})
    review.load(names.map((name) => ({ uri: uriOf(name), path: name, before: before(name), after: after(name) })))
    const outcomes = await Promise.all(names.map((name) => review.undo(name)))
    assert.deepStrictEqual(outcomes.filter((outcome) => outcome !== "done"), [])
    for (const name of names) assert.strictEqual(fs.readFileSync(at(name), "utf8"), before(name), name)
  })

  // A document opened for a file is unsaved between the edit and its save,
  // and VS Code puts a file it finds unsaved outside any editor into a tab
  // (its TextFileEditorTracker, after 800 ms). So one of many is written on
  // disk when no editor holds it, and through its document when one does.
  test("as one of many, writes a file in no editor on disk and an open one through its document", async () => {
    fs.writeFileSync(at("closed.txt"), "after\n")
    fs.writeFileSync(at("open.txt"), "after\n")
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(at("open.txt")))
    await vscode.window.showTextDocument(doc)
    assert.strictEqual(await files.rewrite(uriOf("closed.txt"), "after\n", "before\n", true), true)
    assert.strictEqual(await files.rewrite(uriOf("open.txt"), "after\n", "before\n", true), true)
    assert.strictEqual(fs.readFileSync(at("closed.txt"), "utf8"), "before\n")
    assert.strictEqual(fs.readFileSync(at("open.txt"), "utf8"), "before\n")
    assert.strictEqual(vscode.workspace.textDocuments.some((open) => open.uri.toString() === uriOf("closed.txt")), false)
    assert.deepStrictEqual({ text: doc.getText(), dirty: doc.isDirty }, { text: "before\n", dirty: false })
    // Not what it was told: nothing is written.
    assert.strictEqual(await files.rewrite(uriOf("closed.txt"), "after\n", "again\n", true), false)
    assert.strictEqual(fs.readFileSync(at("closed.txt"), "utf8"), "before\n")
  })

  // How the chat view tells an edit made in an editor from a write that
  // reached the document from the disk (the agent's, while a turn runs). The
  // editor's events are heard by the TypedChanges the view itself uses.
  suite("what a change says about who made it", () => {
    // A document outside the workspace is not reloaded promptly, so these
    // files live inside it.
    const inside = path.join(vscode.workspace.workspaceFolders![0]!.uri.fsPath, ".review-tmp")

    suiteSetup(() => fs.mkdirSync(inside, { recursive: true }))
    suiteTeardown(async () => {
      await vscode.commands.executeCommand("workbench.action.closeAllEditors")
      fs.rmSync(inside, { recursive: true, force: true })
    })

    /** The first change `act` makes to a fresh file's document, as the view takes it. */
    async function changed(name: string, act: (doc: vscode.TextDocument) => unknown) {
      fs.writeFileSync(path.join(inside, name), "before\n")
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(inside, name)))
      await vscode.window.showTextDocument(doc)
      const uri = doc.uri.toString()
      const typedChanges = new TypedChanges()
      const seen = new Promise<{ typed: boolean; reason: vscode.TextDocumentChangeReason | undefined }>((resolve) => {
        const listener = vscode.workspace.onDidChangeTextDocument((event) => {
          if (event.document !== doc) return
          if (!event.contentChanges.length) {
            if (event.document.isDirty) typedChanges.turnedUnsaved(uri)
            return
          }
          typedChanges.changed(uri, event.reason !== undefined || event.document.isDirty, (typed) => {
            listener.dispose()
            resolve({ typed, reason: event.reason })
          })
        })
      })
      await act(doc)
      return seen
    }

    test("a document rewritten from disk is not taken for an edit", async function () {
      this.timeout(30_000)
      const seen = await changed("agent.txt", (doc) => fs.writeFileSync(doc.uri.fsPath, "after, written by another program\n"))
      assert.deepStrictEqual(seen, { typed: false, reason: undefined })
    })

    // Its document is still saved when the edit is announced. The editor says
    // it turned unsaved in an event of its own, and not always within one
    // step of the event loop, which this test once counted on (#826).
    test("a typed edit is taken for one", async () => {
      const seen = await changed("user.txt", () => vscode.commands.executeCommand("type", { text: "typed " }))
      assert.deepStrictEqual(seen, { typed: true, reason: undefined })
    })

    test("an undo names its reason", async () => {
      const seen = await changed("undo.txt", async () => {
        await vscode.commands.executeCommand("type", { text: "typed " })
        const undone = new Promise<vscode.TextDocumentChangeReason | undefined>((resolve) => {
          const listener = vscode.workspace.onDidChangeTextDocument((event) => {
            if (!event.contentChanges.length) return
            listener.dispose()
            resolve(event.reason)
          })
        })
        await vscode.commands.executeCommand("undo")
        assert.strictEqual(await undone, vscode.TextDocumentChangeReason.Undo)
      })
      assert.strictEqual(seen.typed, true)
    })
  })
})
