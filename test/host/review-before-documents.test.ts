import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"
import { BeforeDocuments, REVIEW_SCHEME, reviewedFile } from "../../src/review/before-documents"

describe("a file under review against its before-copy, in the diff editor (#816)", () => {
  const file = vscode.Uri.file("/ws/src/sample.ts").toString()
  let documents: BeforeDocuments
  let held: Record<string, string | null>
  const provider = () => vi.mocked(vscode.workspace.registerTextDocumentContentProvider).mock.calls.at(-1)![1]
  const read = (uri: vscode.Uri) => provider().provideTextDocumentContent(uri, {} as vscode.CancellationToken)
  /** The last diff opened: [left, right, title, options]. */
  const opened = () => vi.mocked(vscode.commands.executeCommand).mock.calls.at(-1)!.slice(1) as [vscode.Uri, vscode.Uri, string, { selection?: vscode.Range }]

  beforeEach(() => {
    vi.mocked(vscode.commands.executeCommand).mockClear()
    held = { [file]: "before\n" }
    documents = new BeforeDocuments((uri) => held[uri])
  })
  afterEach(() => documents.dispose())

  it("opens the file beside its before-copy, at the line asked for", async () => {
    await documents.open({ uri: file, before: "before\n", after: "after\n" }, 18)
    expect(vi.mocked(vscode.commands.executeCommand).mock.calls.at(-1)![0]).toBe("vscode.diff")
    const [left, right, title, options] = opened()
    // The before-copy goes by the file's own path, so it is named and highlighted as that file.
    expect([left.scheme, left.path]).toEqual([REVIEW_SCHEME, "/ws/src/sample.ts"])
    // Either side stands for the file, which is how a command run in the diff knows its file.
    expect([reviewedFile(left), reviewedFile(right)]).toEqual([file, file])
    expect(right.toString()).toBe(file)
    expect(title).toBe("sample.ts (changes by opencode)")
    expect(options.selection!.start.line).toBe(18)
    expect(read(left)).toBe("before\n")
  })

  it("shows a created or deleted file against an empty document", async () => {
    await documents.open({ uri: file, before: null, after: "new\n" })
    const created = opened()
    expect(read(created[0])).toBe("")
    expect([created[1].toString(), created[2], created[3]]).toEqual([file, "sample.ts (created by opencode)", {}])

    // No line to go to: the right side is the empty one.
    await documents.open({ uri: file, before: "old\n", after: null }, 3)
    const deleted = opened()
    expect(read(deleted[0])).toBe("before\n")
    expect([read(deleted[1]), reviewedFile(deleted[1]), deleted[2], deleted[3]]).toEqual(["", file, "sample.ts (deleted by opencode)", {}])
    expect(deleted[1].toString()).not.toBe(deleted[0].toString())
  })

  it("has an open before-copy read again when the review moves it, and only then", async () => {
    await documents.open({ uri: file, before: "before\n", after: "after\n" })
    const [left] = opened()
    const reread = vi.fn()
    provider().onDidChange!(reread)
    read(left)
    documents.refresh()
    expect(reread).not.toHaveBeenCalled()

    // One change kept: the before-copy took its lines.
    held[file] = "before, one change kept\n"
    documents.refresh()
    expect(reread).toHaveBeenCalledTimes(1)
    expect(reread).toHaveBeenCalledWith(left)
    expect(read(left)).toBe("before, one change kept\n")
    documents.refresh()
    expect(reread).toHaveBeenCalledTimes(1)

    // The review let the file go: a diff still open keeps what it showed.
    delete held[file]
    documents.refresh()
    expect(reread).toHaveBeenCalledTimes(1)
    expect(read(left)).toBe("before, one change kept\n")

    // A closed document is not followed any more.
    held[file] = "taken on again\n"
    vi.mocked(vscode.workspace.onDidCloseTextDocument).mock.calls.at(-1)![0]({ uri: left } as vscode.TextDocument)
    documents.refresh()
    expect(reread).toHaveBeenCalledTimes(1)
  })
})
