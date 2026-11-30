import * as vscode from "vscode"
import { log } from "../output"
import type { ReviewEntry } from "./baselines"

/**
 * Disk home for a conversation's before-copies (`<storage>/review/<id>.json`).
 * They are whole files, so they stay out of workspaceState, which the persist
 * loop rewrites every 300 ms.
 *
 * Best-effort like the attachment store: with no storage root, or on a failed
 * read or write, the review simply starts empty.
 */
export class BaselineFile {
  private readonly dir?: vscode.Uri
  private ensuredDir = false

  constructor(base: vscode.Uri | undefined) {
    this.dir = base ? vscode.Uri.joinPath(base, "review") : undefined
  }

  /** Conversation ids are validated so a corrupted one can never leave the folder. */
  private uriFor(conversationID: string): vscode.Uri | undefined {
    if (!this.dir || !/^[A-Za-z0-9_-]+$/.test(conversationID)) return undefined
    return vscode.Uri.joinPath(this.dir, `${conversationID}.json`)
  }

  async load(conversationID: string): Promise<ReviewEntry[]> {
    const uri = this.uriFor(conversationID)
    if (!uri) return []
    try {
      const parsed = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri))) as { entries?: unknown }
      if (!Array.isArray(parsed.entries)) return []
      return parsed.entries.filter(isEntry)
    } catch {
      return []
    }
  }

  async save(conversationID: string, entries: readonly ReviewEntry[]): Promise<void> {
    const uri = this.uriFor(conversationID)
    if (!uri) return
    try {
      if (!entries.length) {
        await vscode.workspace.fs.delete(uri).then(undefined, () => {})
        return
      }
      if (!this.ensuredDir) {
        await vscode.workspace.fs.createDirectory(this.dir!)
        this.ensuredDir = true
      }
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(JSON.stringify({ entries })))
    } catch (e) {
      log("review: could not save the before-copies", e)
    }
  }
}

function isEntry(value: unknown): value is ReviewEntry {
  const entry = (value ?? {}) as Record<string, unknown>
  const text = (side: unknown) => side === null || typeof side === "string"
  const names = entry.names === undefined || (Array.isArray(entry.names) && entry.names.every((name) => typeof name === "string"))
  return typeof entry.uri === "string" && typeof entry.path === "string" && names && text(entry.before) && text(entry.after)
}
