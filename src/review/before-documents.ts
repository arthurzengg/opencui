import * as vscode from "vscode"

export const REVIEW_SCHEME = "opencui-review"
export const OPEN_DIFF = "opencui.review.openDiff"

/** A file under review as a diff needs it: `null` is a file that does not exist. */
export type DiffFile = { uri: string; before: string | null; after: string | null }

/**
 * One side of a diff as a document: a file's before-copy, or the nothing
 * that stands beside a file that was created or deleted. It keeps the file's
 * path, so the diff editor names and highlights it as that file, and carries
 * the file's URI in its query, so it still resolves after the window reloads.
 */
function sideUri(side: "before" | "absent", file: vscode.Uri): vscode.Uri {
  return vscode.Uri.from({ scheme: REVIEW_SCHEME, path: file.path, query: `${side}=${file.toString()}` })
}

/** The file a document shows: itself, or the file whose diff it is a side of. */
export function reviewedFile(document: vscode.Uri): string {
  return document.scheme === REVIEW_SCHEME ? document.query.slice(document.query.indexOf("=") + 1) : document.toString()
}

/**
 * The before-copies of the files under review as read-only documents, and
 * VS Code's diff editor on a file against its own (#816).
 *
 * `before` answers a file's before-copy by URI: `null` for a file that did
 * not exist, undefined for one the review does not hold.
 */
export class BeforeDocuments implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>()
  /** What each open document was last given, to tell when it has to be read again. */
  private readonly given = new Map<string, { uri: vscode.Uri; text: string }>()
  private readonly subscriptions: vscode.Disposable[]

  constructor(private readonly before: (uri: string) => string | null | undefined) {
    this.subscriptions = [
      this.changed,
      vscode.workspace.registerTextDocumentContentProvider(REVIEW_SCHEME, {
        onDidChange: this.changed.event,
        provideTextDocumentContent: (uri) => this.read(uri),
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        if (document.uri.scheme === REVIEW_SCHEME) this.given.delete(document.uri.toString())
      }),
    ]
  }

  /** The review changed: the open before-copies that no longer read as it has them are read again. */
  refresh() {
    for (const { uri, text } of this.given.values()) {
      const now = this.textOf(uri)
      if (now !== undefined && now !== text) this.changed.fire(uri)
    }
  }

  /** Opens the diff of a file against its before-copy, at a line of the file as it reads now. */
  async open(file: DiffFile, line?: number) {
    const uri = vscode.Uri.parse(file.uri, true)
    const name = uri.path.slice(uri.path.lastIndexOf("/") + 1)
    const what = file.before === null ? "created by opencode" : file.after === null ? "deleted by opencode" : "changes by opencode"
    await vscode.commands.executeCommand(
      "vscode.diff",
      sideUri(file.before === null ? "absent" : "before", uri),
      file.after === null ? sideUri("absent", uri) : uri,
      `${name} (${what})`,
      line === undefined || file.after === null ? {} : { selection: new vscode.Range(line, 0, line, 0) },
    )
  }

  dispose() {
    for (const subscription of this.subscriptions) subscription.dispose()
    this.given.clear()
  }

  private textOf(uri: vscode.Uri): string | undefined {
    if (uri.query.startsWith("absent=")) return ""
    const before = this.before(reviewedFile(uri))
    return before === undefined ? undefined : (before ?? "")
  }

  private read(uri: vscode.Uri): string {
    const key = uri.toString()
    // A file the review has let go keeps the text its diff last showed.
    const text = this.textOf(uri) ?? this.given.get(key)?.text ?? ""
    this.given.set(key, { uri, text })
    return text
  }
}
