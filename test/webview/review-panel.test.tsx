import { describe, it, expect, vi, afterEach } from "vitest"
import { render, screen, cleanup } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { ReviewPanel } from "../../webview/src/components/ReviewPanel"
import type { Message } from "../../webview/src/hooks/useChatState"

afterEach(cleanup)

function editMessage(id: string, opts: {
  filePath: string
  patch: string
  additions: number
  deletions: number
  callID?: string
}): Message {
  return {
    id,
    role: "assistant",
    blocks: [
      {
        type: "tool",
        update: {
          callID: opts.callID ?? `c-${id}`,
          tool: "edit",
          status: "completed",
          input: { filePath: opts.filePath },
          metadata: {
            filediff: { patch: opts.patch, additions: opts.additions, deletions: opts.deletions },
          },
        },
      },
    ],
  } as unknown as Message
}

function createMessage(id: string, opts: { filePath: string; content: string }): Message {
  return {
    id,
    role: "assistant",
    blocks: [
      {
        type: "tool",
        update: {
          callID: `c-${id}`,
          tool: "write",
          status: "completed",
          input: { filePath: opts.filePath, content: opts.content },
          metadata: { exists: false },
        },
      },
    ],
  } as unknown as Message
}

describe("ReviewPanel", () => {
  it("renders nothing when there are no pending changes", () => {
    const { container } = render(
      <ReviewPanel reviewRevision={0} messages={[]} reviewedHunks={{}} />,
    )
    expect(container.firstChild).toBeNull()
  })

  it("shows a single-row header for one pending change", () => {
    const messages = [
      editMessage("m1", {
        filePath: "src/foo.ts",
        patch: "@@ -1 +1 @@\n-old\n+new",
        additions: 1,
        deletions: 1,
      }),
    ]
    const { container } = render(<ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={{}} />)
    expect(screen.getByText("Review")).toBeInTheDocument()
    // The single-file card is one row: the filename shows once (no duplicate
    // body row), with inline Keep/Undo in the header.
    expect(screen.getByText("foo.ts")).toBeInTheDocument()
    expect(container.querySelector(".review-stat.add")?.textContent).toBe("+1")
    expect(container.querySelector(".review-stat.del")?.textContent).toBe("-1")
  })

  it("shows 'N files' summary for multi-file changes", () => {
    const messages = [
      editMessage("m1", { filePath: "a.ts", patch: "@@ -1 +1 @@\n+a", additions: 1, deletions: 0 }),
      editMessage("m2", { filePath: "b.ts", patch: "@@ -1 +1 @@\n+b", additions: 1, deletions: 0 }),
      editMessage("m3", { filePath: "c.ts", patch: "@@ -1 +1 @@\n+c", additions: 1, deletions: 0 }),
    ]
    render(<ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={{}} />)
    expect(screen.getByText(/Review changes/)).toBeInTheDocument()
    expect(screen.getByText(/3 files/)).toBeInTheDocument()
  })

  it("aggregates additions/deletions for the same path across multiple changes", () => {
    const messages = [
      editMessage("m1", { filePath: "foo.ts", patch: "@@\n+a\n+b\n+c", additions: 3, deletions: 0, callID: "edit-1" }),
      editMessage("m2", { filePath: "foo.ts", patch: "@@\n+d\n-e", additions: 1, deletions: 1, callID: "edit-2" }),
    ]
    const { container } = render(<ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={{}} />)
    // Single row (path collapsed) but stats aggregated across the two records
    expect(screen.getAllByRole("button", { name: /Keep changes in foo.ts/ })).toHaveLength(1)
    // Header shows combined stats
    expect(container.querySelector(".review-stat.add")?.textContent).toBe("+4")
    expect(container.querySelector(".review-stat.del")?.textContent).toBe("-1")
  })

  it("keeps a zero count in its slot without drawing it (#746)", () => {
    const messages = [
      createMessage("m1", { filePath: "new.ts", content: "line1\n" }),
      editMessage("m2", { filePath: "b.ts", patch: "@@ -1 +1 @@\n-a\n+b", additions: 1, deletions: 1 }),
    ]
    const { container } = render(<ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={{}} />)
    const stats = Array.from(container.querySelectorAll(".review-file-stat"), (el) => [el.textContent, el.classList.contains("is-zero")])
    expect(stats).toEqual([["+1", false], ["-0", true], ["+1", false], ["-1", false]])
  })

  it("applies the kind-created class for a new file", () => {
    const messages = [createMessage("m1", { filePath: "new.ts", content: "line1\nline2\nline3" })]
    const { container } = render(<ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={{}} />)
    expect(container.querySelector(".kind-created")).not.toBeNull()
  })

  it("disambiguates same-basename paths in row labels", () => {
    const messages = [
      editMessage("m1", { filePath: "views/index.ts", patch: "@@\n+a", additions: 1, deletions: 0 }),
      editMessage("m2", { filePath: "admin/index.ts", patch: "@@\n+b", additions: 1, deletions: 0 }),
    ]
    render(<ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={{}} />)
    expect(screen.getByText("views/index.ts")).toBeInTheDocument()
    expect(screen.getByText("admin/index.ts")).toBeInTheDocument()
  })

  it("invokes onReviewAllInChange('accepted') when Keep is clicked", async () => {
    const user = userEvent.setup()
    const onReviewAllInChange = vi.fn()
    const messages = [
      editMessage("m1", { filePath: "foo.ts", patch: "@@\n+a", additions: 1, deletions: 0, callID: "call-x" }),
    ]
    render(
      <ReviewPanel
        reviewRevision={0}
        messages={messages}
        reviewedHunks={{}}
        onReviewAllInChange={onReviewAllInChange}
      />,
    )
    const keep = screen.getByRole("button", { name: /Keep changes in foo.ts/ })
    await user.click(keep)
    expect(onReviewAllInChange).toHaveBeenCalledWith(expect.any(String), "foo.ts", "accepted")
  })

  it("invokes onReviewAllInChange('rejected') when Undo is clicked", async () => {
    const user = userEvent.setup()
    const onReviewAllInChange = vi.fn()
    const messages = [
      editMessage("m1", { filePath: "foo.ts", patch: "@@\n+a", additions: 1, deletions: 0 }),
    ]
    render(
      <ReviewPanel
        reviewRevision={0}
        messages={messages}
        reviewedHunks={{}}
        onReviewAllInChange={onReviewAllInChange}
      />,
    )
    await user.click(screen.getByRole("button", { name: /Undo changes in foo.ts/ }))
    expect(onReviewAllInChange).toHaveBeenCalledWith(expect.any(String), "foo.ts", "rejected")
  })

  it("calls onSelectPath and onOpenReviewChange when the single-file header is clicked", async () => {
    const user = userEvent.setup()
    const onSelectPath = vi.fn()
    const onOpenReviewChange = vi.fn()
    const messages = [
      editMessage("m1", { filePath: "foo.ts", patch: "@@\n+a", additions: 1, deletions: 0 }),
    ]
    const { container } = render(
      <ReviewPanel
        reviewRevision={0}
        messages={messages}
        reviewedHunks={{}}
        onSelectPath={onSelectPath}
        onOpenReviewChange={onOpenReviewChange}
      />,
    )
    const head = container.querySelector(".review-head") as HTMLElement
    await user.click(head)
    expect(onSelectPath).toHaveBeenCalledWith("foo.ts")
    expect(onOpenReviewChange).toHaveBeenCalled()
  })

  it("hides files where all hunks are reviewed", () => {
    const messages = [
      editMessage("m1", { filePath: "foo.ts", patch: "@@ -1,1 +1,1 @@\n-a\n+b", additions: 1, deletions: 1 }),
    ]
    // Simulate the hunk being already accepted via reviewKey: source:path:hunkID
    // splitDiff produces hunk id = "0-@@ -1,1 +1,1 @@"
    const reviewedHunks = { "c-m1:foo.ts:0-@@ -1,1 +1,1 @@": "accepted" as const }
    const { container } = render(
      <ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={reviewedHunks} />,
    )
    // No pending → panel returns null
    expect(container.firstChild).toBeNull()
  })

  it("toggles the panel via the header button (multi-file)", async () => {
    const user = userEvent.setup()
    const messages = [
      editMessage("m1", { filePath: "a.ts", patch: "@@\n+a", additions: 1, deletions: 0 }),
      editMessage("m2", { filePath: "b.ts", patch: "@@\n+b", additions: 1, deletions: 0 }),
    ]
    const { container } = render(<ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={{}} />)
    const header = container.querySelector(".review-head") as HTMLButtonElement
    expect(header.getAttribute("aria-expanded")).toBe("true")
    await user.click(header)
    expect(header.getAttribute("aria-expanded")).toBe("false")
  })

  it("renders 'Keep all' / 'Undo all' bulk buttons in the header when there are multiple files", () => {
    const messages = [
      editMessage("m1", { filePath: "a.ts", patch: "@@\n+a", additions: 1, deletions: 0 }),
      editMessage("m2", { filePath: "b.ts", patch: "@@\n+b", additions: 1, deletions: 0 }),
    ]
    render(<ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={{}} />)
    expect(screen.getByRole("button", { name: /Keep all/i })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Undo all/i })).toBeInTheDocument()
  })

  it("keeps each bulk button's word in its own span so a narrow card can hide it", () => {
    // The `review-card` container query drops these labels below 420px, which
    // is what stops the head's counts from colliding with the buttons. A bare
    // text node would be unhideable and the collision would come back.
    const messages = [
      editMessage("m1", { filePath: "a.ts", patch: "@@\n+a", additions: 1, deletions: 0 }),
      editMessage("m2", { filePath: "b.ts", patch: "@@\n+b", additions: 1, deletions: 0 }),
    ]
    const { container } = render(<ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={{}} />)
    expect([...container.querySelectorAll(".review-bulk-label")].map((n) => n.textContent)).toEqual([
      "Keep all",
      "Undo all",
    ])
    // Hiding the word must not cost the button its name — that comes from
    // aria-label, not the text.
    expect(screen.getByRole("button", { name: "Keep all changes" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Undo all changes" })).toBeInTheDocument()
  })

  it("hides the bulk buttons when there is only a single file (the row button suffices)", () => {
    const messages = [
      editMessage("m1", { filePath: "only.ts", patch: "@@\n+a", additions: 1, deletions: 0 }),
    ]
    render(<ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={{}} />)
    expect(screen.queryByRole("button", { name: /Keep all/i })).toBeNull()
    expect(screen.queryByRole("button", { name: /Undo all/i })).toBeNull()
  })

  it("Keep all calls onReviewAllInChange('accepted') once per pending file", async () => {
    const user = userEvent.setup()
    const onReviewAllInChange = vi.fn()
    const messages = [
      editMessage("m1", { filePath: "a.ts", patch: "@@\n+a", additions: 1, deletions: 0, callID: "c1" }),
      editMessage("m2", { filePath: "b.ts", patch: "@@\n+b", additions: 1, deletions: 0, callID: "c2" }),
    ]
    render(
      <ReviewPanel
        reviewRevision={0}
        messages={messages}
        reviewedHunks={{}}
        onReviewAllInChange={onReviewAllInChange}
      />,
    )
    await user.click(screen.getByRole("button", { name: /Keep all/i }))
    expect(onReviewAllInChange).toHaveBeenCalledTimes(2)
    expect(onReviewAllInChange).toHaveBeenNthCalledWith(1, expect.any(String), "a.ts", "accepted")
    expect(onReviewAllInChange).toHaveBeenNthCalledWith(2, expect.any(String), "b.ts", "accepted")
  })

  it("Undo all calls onReviewAllInChange('rejected') once per pending file", async () => {
    const user = userEvent.setup()
    const onReviewAllInChange = vi.fn()
    const messages = [
      editMessage("m1", { filePath: "a.ts", patch: "@@\n+a", additions: 1, deletions: 0 }),
      editMessage("m2", { filePath: "b.ts", patch: "@@\n+b", additions: 1, deletions: 0 }),
    ]
    render(
      <ReviewPanel
        reviewRevision={0}
        messages={messages}
        reviewedHunks={{}}
        onReviewAllInChange={onReviewAllInChange}
      />,
    )
    await user.click(screen.getByRole("button", { name: /Undo all/i }))
    expect(onReviewAllInChange).toHaveBeenCalledTimes(2)
    expect(onReviewAllInChange.mock.calls.every((c) => c[2] === "rejected")).toBe(true)
  })

  it("clicking the bulk buttons does NOT toggle the panel collapse", async () => {
    const user = userEvent.setup()
    const messages = [
      editMessage("m1", { filePath: "a.ts", patch: "@@\n+a", additions: 1, deletions: 0 }),
      editMessage("m2", { filePath: "b.ts", patch: "@@\n+b", additions: 1, deletions: 0 }),
    ]
    const { container } = render(
      <ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={{}} onReviewAllInChange={vi.fn()} />,
    )
    const header = container.querySelector(".review-head") as HTMLButtonElement
    expect(header.getAttribute("aria-expanded")).toBe("true")
    await user.click(screen.getByRole("button", { name: /Keep all/i }))
    expect(header.getAttribute("aria-expanded")).toBe("true") // not collapsed
  })

  // Files the host reviews against the text they had before the turn (#809).
  describe("files the host holds a before-copy for", () => {
    const hostFiles = [
      { path: "src/notes.md", kind: "updated" as const, additions: 2, deletions: 2 },
      { path: "src/gone.ts", kind: "deleted" as const, additions: 0, deletions: 7 },
    ]

    it("lists them with the host's counts and reviews them by path", async () => {
      const user = userEvent.setup()
      const onReviewFile = vi.fn()
      const onReviewAllInChange = vi.fn()
      render(
        <ReviewPanel reviewRevision={0} messages={[]} reviewedHunks={{}} files={hostFiles} onReviewFile={onReviewFile} onReviewAllInChange={onReviewAllInChange} />,
      )
      expect(screen.getByText("2 files")).toBeInTheDocument()
      const deleted = screen.getByText("gone.ts").closest(".review-file")!
      expect(deleted).toHaveClass("kind-deleted")
      expect(deleted.querySelector(".review-file-stat.del")).toHaveTextContent("-7")
      await user.click(screen.getByRole("button", { name: /Undo changes in gone.ts/ }))
      await user.click(screen.getByRole("button", { name: /Keep changes in notes.md/ }))
      expect(onReviewFile.mock.calls).toEqual([["src/gone.ts", "rejected"], ["src/notes.md", "accepted"]])
      expect(onReviewAllInChange).not.toHaveBeenCalled()
    })

    // The edit tool names the file by its absolute path; the host says which
    // names it holds, so the file is listed once, from the host.
    it("leaves a file to the host when a tool result describes it too", () => {
      const messages = [editMessage("m1", { filePath: "/ws/src/notes.md", patch: "@@ -1 +1 @@\n-old\n+new", additions: 1, deletions: 1 })]
      render(
        <ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={{}} files={[hostFiles[0]!]} tracked={["src/notes.md", "/ws/src/notes.md"]} />,
      )
      expect(screen.getAllByRole("button", { name: /Keep changes in notes.md/ })).toHaveLength(1)
      expect(document.querySelector(".review-stat.add")).toHaveTextContent("+2")
    })

    // The host's files go in one request however many there are (#822); a
    // request a file had the host undo hundreds at once, and most failed.
    it("Keep all and Undo all ask once for the host's files, and for each one built from tool results", async () => {
      const user = userEvent.setup()
      const onReviewFile = vi.fn()
      const onReviewAllFiles = vi.fn()
      const onReviewAllInChange = vi.fn()
      const messages = [editMessage("m1", { filePath: "ignored.log", patch: "@@\n+a", additions: 1, deletions: 0 })]
      render(
        <ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={{}} files={hostFiles} tracked={["src/notes.md", "src/gone.ts"]} onReviewFile={onReviewFile} onReviewAllFiles={onReviewAllFiles} onReviewAllInChange={onReviewAllInChange} />,
      )
      await user.click(screen.getByRole("button", { name: /Keep all/i }))
      expect(onReviewAllFiles.mock.calls).toEqual([["accepted"]])
      expect(onReviewAllInChange.mock.calls).toEqual([[expect.any(String), "ignored.log", "accepted"]])
      await user.click(screen.getByRole("button", { name: /Undo all/i }))
      expect(onReviewAllFiles.mock.calls).toEqual([["accepted"], ["rejected"]])
      expect(onReviewFile).not.toHaveBeenCalled()
    })

    // The host refuses Undo while a turn runs (#814); the card shows why
    // instead of offering a click that does nothing.
    it("holds every Undo back while a turn runs, and leaves Keep alone", async () => {
      const user = userEvent.setup()
      const onReviewFile = vi.fn()
      const onReviewAllFiles = vi.fn()
      const onReviewAllInChange = vi.fn()
      const messages = [editMessage("m1", { filePath: "ignored.log", patch: "@@\n+a", additions: 1, deletions: 0 })]
      const card = (undoWaits: boolean) => (
        <ReviewPanel reviewRevision={0} messages={messages} reviewedHunks={{}} files={[hostFiles[0]!]} tracked={["src/notes.md"]} undoWaits={undoWaits} onReviewFile={onReviewFile} onReviewAllFiles={onReviewAllFiles} onReviewAllInChange={onReviewAllInChange} />
      )
      const { rerender } = render(card(true))
      const undos = screen.getAllByRole("button", { name: /^Undo/ })
      expect(undos).toHaveLength(3)
      for (const undo of undos) {
        expect(undo).toHaveAttribute("aria-disabled", "true")
        expect(undo).toHaveAttribute("title", "Undo is available when opencode finishes")
        await user.click(undo)
      }
      expect(onReviewFile).not.toHaveBeenCalled()
      expect(onReviewAllFiles).not.toHaveBeenCalled()
      expect(onReviewAllInChange).not.toHaveBeenCalled()
      await user.click(screen.getByRole("button", { name: /Keep changes in notes.md/ }))
      expect(onReviewFile).toHaveBeenCalledWith("src/notes.md", "accepted")

      rerender(card(false))
      const undo = screen.getByRole("button", { name: /Undo changes in notes.md/ })
      expect(undo).not.toHaveAttribute("aria-disabled")
      await user.click(undo)
      expect(onReviewFile).toHaveBeenLastCalledWith("src/notes.md", "rejected")
    })
  })
})
