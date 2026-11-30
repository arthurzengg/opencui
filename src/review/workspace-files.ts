import * as vscode from "vscode"
import { revertChanges } from "./line-diff"
import type { ReviewFiles } from "./baselines"

// Strict: a file in another encoding fails to read here and stays on the
// review's older path, instead of being written back as mangled UTF-8.
const decoder = new TextDecoder("utf-8", { fatal: true })

/**
 * The review's file access through VS Code. An open document's text stands
 * for the file, so unsaved edits count and every write lands in the editor's
 * undo history.
 */
export function workspaceFiles(): ReviewFiles {
  const openDocument = (uri: string) => vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri)
  return {
    async read(uri) {
      const doc = openDocument(uri)
      if (doc) return doc.getText()
      try {
        return decoder.decode(await vscode.workspace.fs.readFile(vscode.Uri.parse(uri, true)))
      } catch (e) {
        return e instanceof vscode.FileSystemError && e.code === "FileNotFound" ? null : undefined
      }
    },
    async rewrite(uri, from, to) {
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
