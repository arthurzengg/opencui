import { afterEach, describe, expect, it } from "vitest"
import * as vscode from "vscode"
import { workspaceFiles } from "../../src/review/workspace-files"

// Measured in a real editor in test/integration/review-files.test.ts; this is
// the choice between the two readings.
describe("what the review reads for a file that is open in an editor (#819)", () => {
  const workspace = vscode.workspace as unknown as { textDocuments: unknown[] }
  const disk = (vscode as unknown as { __fsFiles: Map<string, Uint8Array> }).__fsFiles
  const uri = vscode.Uri.file("/ws/src/sample.ts")

  afterEach(() => {
    workspace.textDocuments = []
    disk.clear()
  })

  it("reads a saved document from the disk and an unsaved one from its editor", async () => {
    const document = { uri, isDirty: false, getText: () => "as the editor has it\n" }
    workspace.textDocuments = [document]
    disk.set(uri.toString(), new TextEncoder().encode("as the agent just wrote it\n"))
    expect(await workspaceFiles().read(uri.toString())).toBe("as the agent just wrote it\n")
    document.isDirty = true
    expect(await workspaceFiles().read(uri.toString())).toBe("as the editor has it\n")
  })
})
