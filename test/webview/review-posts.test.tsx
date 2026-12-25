import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import App from "../../webview/src/App"
import { vscode } from "../../webview/src/vscode"
import { post } from "./host-messages"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  document.documentElement.removeAttribute("style")
})

describe("what the host tells the panel about the review", () => {
  // The host marks a tool result kept a moment after the result arrives
  // (#872); until then it would make a card.
  it("draws no card from tool results while changes are kept with no review", async () => {
    render(<App />)
    const edit = { callID: "c1", tool: "edit", status: "completed" as const, input: { filePath: "ignored.log" }, metadata: { filediff: { patch: "@@ -1 +1 @@\n-a\n+b\n", additions: 1, deletions: 1 } } }
    await post({ type: "reviewFiles", files: [], tracked: [], undoWaits: false, autoKeep: true }, { type: "assistantStart", id: "a1" }, { type: "tool", id: "a1", update: edit })
    expect(document.querySelector(".review-panel")).toBeNull()
    await post({ type: "reviewFiles", files: [], tracked: [], undoWaits: false, autoKeep: false })
    expect(screen.getByRole("button", { name: /Keep changes in ignored.log/ })).toBeInTheDocument()
  })
})

describe("what the panel sends the host for the review", () => {
  it("reports the theme's gutter colours when it starts (#821) and asks once for every file at Keep all (#822)", async () => {
    const posted = vi.spyOn(vscode, "post")
    const sent = () => posted.mock.calls.map(([msg]) => msg)
    document.documentElement.style.setProperty("--vscode-editorGutter-addedBackground", "#72c892")
    document.documentElement.style.setProperty("--vscode-editorGutter-deletedBackground", "#f28772")
    render(<App />)
    expect(sent()).toContainEqual({ type: "gutterColors", added: "#72c892", removed: "#f28772" })

    await post({
      type: "reviewFiles",
      files: [
        { path: "a.ts", kind: "updated", additions: 1, deletions: 1 },
        { path: "b.ts", kind: "created", additions: 2, deletions: 0 },
      ],
      tracked: ["a.ts", "b.ts"],
      undoWaits: false,
    })
    await userEvent.setup().click(screen.getByRole("button", { name: "Keep all changes" }))
    expect(sent().filter((msg) => msg.type.startsWith("review"))).toEqual([{ type: "reviewAllFiles", action: "accepted" }])
  })
})
