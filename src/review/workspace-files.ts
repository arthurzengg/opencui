import * as vscode from "vscode"
import { revertChanges } from "./line-diff"
import type { ReviewFiles } from "./baselines"

// Strict: a file in another encoding fails to read here and stays on the
// review's older path, instead of being written back as mangled UTF-8.
const decoder = new TextDecoder("utf-8", { fatal: true })

/**
 * The review's file access through VS Code. A document with unsaved edits
 * stands for its file, so they count. A file is rewritten through its
 * document, so the write lands in the editor's undo history; only a file in
 * no editor, undone as one of many, is written on disk.
 */
export function workspaceFiles(): ReviewFiles {
  const openDocument = (uri: string) => vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri)
  const read: ReviewFiles["read"] = async (uri) => {
    const doc = openDocument(uri)
    if (doc?.isDirty) return doc.getText()
    // A saved document is read from the disk: after the agent or a revert
    // wrote the file its editor shows the old text for a moment longer, and
    // a deleted file's tab keeps its text.
    try {
      return decoder.decode(await vscode.workspace.fs.readFile(vscode.Uri.parse(uri, true)))
    } catch (e) {
      return e instanceof vscode.FileSystemError && e.code === "FileNotFound" ? null : undefined
    }
  }
  return {
    read,
    async rewrite(uri, from, to, quiet) {
      // One of many, and in no editor: written where it lies. A document
      // opened for it would be unsaved for a moment, and VS Code puts a file
      // it finds unsaved outside any editor into a tab (#822).
      if (quiet && !openDocument(uri)) {
        if ((await read(uri)) !== from) return false
        await vscode.workspace.fs.writeFile(vscode.Uri.parse(uri, true), new TextEncoder().encode(to))
        return true
      }
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri, true))
      if (doc.getText() !== from) return false
      const edit = new vscode.WorkspaceEdit()
      for (const change of revertChanges(to, from)) {
        edit.replace(doc.uri, new vscode.Range(doc.positionAt(change.offset), doc.positionAt(change.offset + change.length)), change.text)
      }
      if (!(await vscode.workspace.applyEdit(edit))) return false
      // Saved, because the agent reads the disk and not the editor.
      await doc.save()
      return doc.getText() === to
    },
    async create(uri, text) {
      const target = vscode.Uri.parse(uri, true)
      try {
        await vscode.workspace.fs.stat(target)
        return false
      } catch {
        await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(text))
        return true
      }
    },
    async remove(uri) {
      try {
        await vscode.workspace.fs.delete(vscode.Uri.parse(uri, true), { useTrash: false })
        return true
      } catch {
        return false
      }
    },
  }
}
