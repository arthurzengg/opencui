import { describe, it, expect, vi, afterEach } from "vitest"
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { PromptBox, detectMention, findMentionRanges, findChipAtCaret, makeAttachmentLabel } from "../../webview/src/components/PromptBox"

afterEach(cleanup)

/** Type `@`, wait for the category menu, then press Enter to select "Files". */
async function enterFilesCategory(user: ReturnType<typeof userEvent.setup>, target: Element) {
  await user.type(target, "@")
  await waitFor(() => expect(screen.getByText("Files")).toBeInTheDocument())
  await user.keyboard("{Enter}")
}

describe("PromptBox blur-dismiss timer", () => {
  // The 120ms deferred picker dismissal must die with the component —
  // a timer surviving unmount setStates into a torn-down tree (the flaky
  // "window is not defined" CI failure once jsdom's realm is gone, #415).
  it("cancels the deferred dismissal on unmount and never stacks timers", () => {
    vi.useFakeTimers()
    try {
      const { unmount } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} />)
      const textarea = screen.getByRole("textbox")
      const before = vi.getTimerCount()
      fireEvent.blur(textarea)
      fireEvent.blur(textarea)
      expect(vi.getTimerCount()).toBe(before + 1)
      unmount()
      expect(vi.getTimerCount()).toBe(before)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("PromptBox", () => {
  it("renders a textarea with placeholder", () => {
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} />)
    expect(screen.getByPlaceholderText(/for commands.*for files.*Enter to send/i)).toBeInTheDocument()
  })

  it("uses a compact one-row textarea in edit mode", () => {
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} variant="edit" initial={{ text: "hi" }} />)
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).rows).toBe(1)
  })

  it("keeps the docked (bottom) send composer at two rows", () => {
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} />)
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).rows).toBe(2)
  })

  it("gives the empty-state (top) composer an extra row", () => {
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} position="top" />)
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).rows).toBe(3)
  })

  it("applies bottom composer chrome only to the send composer", () => {
    const { container, rerender } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} />)
    expect(container.querySelector(".promptbox")).toHaveClass("promptbox--bottom")

    rerender(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} variant="edit" initial={{ text: "hi" }} />)
    expect(container.querySelector(".promptbox")).toHaveClass("promptbox--edit")
    expect(container.querySelector(".promptbox")).not.toHaveClass("promptbox--bottom")
  })

  it("applies host-injected composer text on each nonce bump (/undo restore, /redo clear)", () => {
    const textarea = () => screen.getByRole("textbox") as HTMLTextAreaElement
    const { rerender } = render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} inject={{ text: "", nonce: 0 }} />,
    )
    expect(textarea().value).toBe("")

    rerender(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} inject={{ text: "restored prompt", nonce: 1 }} />,
    )
    expect(textarea().value).toBe("restored prompt")

    rerender(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} inject={{ text: "", nonce: 2 }} />)
    expect(textarea().value).toBe("")
  })

  it("Send button is disabled when textarea is empty", () => {
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} />)
    expect((screen.getByRole("button", { name: /^Send$/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it("renders context usage in the bottom-left composer control", () => {
    render(
      <PromptBox
        busy={false}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        contextUsage={{ tokens: 50_000, limit: 200_000, percent: 25, model: "openai/gpt-5" }}
      />,
    )
    expect(screen.getByRole("status", { name: /context 25% used/i })).toBeInTheDocument()
    const indicator = screen.getByTitle(/Context: 50K \/ 200K · 25% · openai\/gpt-5/)
    expect(indicator).toHaveAttribute("data-tooltip", "50K / 200K · 25%")
  })

  // The session's spend was only in the native title; the tooltip the panel
  // draws showed tokens and percent (#792).
  it("shows what the session has spent in the context tooltip", () => {
    render(
      <PromptBox
        busy={false}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        contextUsage={{ tokens: 50_000, limit: 200_000, percent: 25, model: "anthropic/claude-sonnet-5-5", cost: 5.9879 }}
      />,
    )
    expect(screen.getByRole("status", { name: /context 25% used/i })).toHaveAttribute("data-tooltip", "50K / 200K · 25% · $5.99 spent")
  })

  it("keeps context usage out of edit composers", () => {
    render(
      <PromptBox
        busy={false}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        variant="edit"
        initial={{ text: "hi" }}
        contextUsage={{ tokens: 50_000, limit: 200_000, percent: 25 }}
      />,
    )
    expect(screen.queryByRole("status", { name: /context/i })).not.toBeInTheDocument()
  })

  it("Send button enables once user types", async () => {
    const user = userEvent.setup()
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} />)
    await user.type(screen.getByRole("textbox"), "hi")
    expect((screen.getByRole("button", { name: /^Send$/ }) as HTMLButtonElement).disabled).toBe(false)
  })

  it("Enter without shift triggers onSend with trimmed text and clears the textarea", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(<PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "  hello world  ")
    await user.keyboard("{Enter}")
    expect(onSend).toHaveBeenCalledWith("hello world", undefined, undefined, undefined)
    expect(textarea.value).toBe("")
  })

  it("Enter does NOT submit while aborting, matching the disabled Stopping… button", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    // During the abort drain, assistantDone can clear busy while aborting is
    // still true — Enter used to slip through and race the in-flight abort.
    render(<PromptBox busy={false} aborting={true} onSend={onSend} onAbort={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "too eager")
    await user.keyboard("{Enter}")
    expect(onSend).not.toHaveBeenCalled()
    expect(textarea.value).toBe("too eager")
  })

  it("Shift+Enter inserts a newline instead of submitting", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(<PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "first")
    await user.keyboard("{Shift>}{Enter}{/Shift}")
    await user.type(textarea, "second")
    expect(onSend).not.toHaveBeenCalled()
    expect(textarea.value).toBe("first\nsecond")
  })

  it("Send button click submits", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(<PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} />)
    await user.type(screen.getByRole("textbox"), "hello")
    await user.click(screen.getByRole("button", { name: /^Send$/ }))
    expect(onSend).toHaveBeenCalledWith("hello", undefined, undefined, undefined)
  })

  it("renders Stop button (not Send) when busy", () => {
    render(<PromptBox busy={true} onSend={vi.fn()} onAbort={vi.fn()} />)
    expect(screen.getByRole("button", { name: /^Stop$/ })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /^Send$/ })).not.toBeInTheDocument()
  })

  it("Stop button fires onAbort", async () => {
    const user = userEvent.setup()
    const onAbort = vi.fn()
    render(<PromptBox busy={true} onSend={vi.fn()} onAbort={onAbort} />)
    await user.click(screen.getByRole("button", { name: /^Stop$/ }))
    expect(onAbort).toHaveBeenCalled()
  })

  it("shows disabled Stopping… button while aborting (not Stop, not Send)", () => {
    render(<PromptBox busy={true} aborting={true} onSend={vi.fn()} onAbort={vi.fn()} />)
    const btn = screen.getByRole("button", { name: /^Stopping…$/ }) as HTMLButtonElement
    expect(btn.disabled).toBe(true)
    expect(screen.queryByRole("button", { name: /^Stop$/ })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /^Send$/ })).not.toBeInTheDocument()
  })

  it("does NOT submit when Enter is pressed during IME composition (Chinese / Japanese / Korean input)", () => {
    const onSend = vi.fn()
    render(<PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    // Simulate the IME composition Enter: React's synthetic event exposes
    // `nativeEvent.isComposing` while a composition is in progress. The
    // browser's default behavior is to commit the candidate, not bubble Enter
    // to our handler.
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    Object.defineProperty(event, "isComposing", { value: true, configurable: true })
    textarea.value = "你好"
    textarea.dispatchEvent(event)
    expect(onSend).not.toHaveBeenCalled()
  })

  it("does not submit empty/whitespace input on Enter", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(<PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} />)
    const textarea = screen.getByRole("textbox")
    await user.type(textarea, "   ")
    await user.keyboard("{Enter}")
    expect(onSend).not.toHaveBeenCalled()
  })
})

describe("detectMention", () => {
  it("returns the active @ token when cursor is right after @", () => {
    expect(detectMention("@", 1)).toEqual({ start: 0, query: "" })
  })

  it("returns the active @ with partial query", () => {
    expect(detectMention("@foo", 4)).toEqual({ start: 0, query: "foo" })
  })

  it("triggers after a leading space", () => {
    expect(detectMention("look @", 6)).toEqual({ start: 5, query: "" })
  })

  it("triggers even when @ follows non-whitespace (e.g. `look@`)", () => {
    expect(detectMention("look@", 5)).toEqual({ start: 4, query: "" })
  })

  it("triggers inside an email-style fragment too — picker is non-modal so this is fine", () => {
    expect(detectMention("a@b", 3)).toEqual({ start: 1, query: "b" })
  })

  it("returns undefined when whitespace appears before the cursor", () => {
    expect(detectMention("@foo bar", 8)).toBeUndefined()
  })

  it("supports cursor in the middle of @path", () => {
    expect(detectMention("@src/foo.ts", 5)).toEqual({ start: 0, query: "src/" })
  })

  it("returns undefined when there is no @ at all", () => {
    expect(detectMention("plain text", 5)).toBeUndefined()
  })

  it("returns the most recent @ when there are several", () => {
    expect(detectMention("@one @two", 9)).toEqual({ start: 5, query: "two" })
  })
})

describe("PromptBox @file autocomplete", () => {
  it("shows the category menu after typing @, then file hits after selecting Files", async () => {
    const user = userEvent.setup()
    const searchFiles = vi.fn().mockResolvedValue([
      { path: "src/foo.ts", name: "foo.ts" },
      { path: "src/bar.ts", name: "bar.ts" },
    ])
    render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />,
    )
    await enterFilesCategory(user, screen.getByRole("textbox"))
    await waitFor(() => expect(searchFiles).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByText("foo.ts")).toBeInTheDocument())
    expect(screen.getByText("bar.ts")).toBeInTheDocument()
  })

  it("filters results as the user types after @", async () => {
    const user = userEvent.setup()
    const searchFiles = vi.fn().mockImplementation(async (q: string) => {
      if (q === "ba") return [{ path: "src/bar.ts", name: "bar.ts" }]
      return [
        { path: "src/foo.ts", name: "foo.ts" },
        { path: "src/bar.ts", name: "bar.ts" },
      ]
    })
    render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />,
    )
    await user.type(screen.getByRole("textbox"), "@ba")
    await waitFor(() => expect(searchFiles).toHaveBeenCalledWith("ba"))
    await waitFor(() => expect(screen.queryByText("foo.ts")).toBeNull())
    expect(screen.getByText("bar.ts")).toBeInTheDocument()
  })

  it("debounces rapid keystrokes into one search for the settled query", async () => {
    const searchFiles = vi.fn().mockResolvedValue([{ path: "src/bar.ts", name: "bar.ts" }])
    render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />,
    )
    const textarea = screen.getByRole("textbox")
    // Three changes inside the debounce window — only the settled query fires.
    fireEvent.change(textarea, { target: { value: "@b" } })
    fireEvent.change(textarea, { target: { value: "@ba" } })
    fireEvent.change(textarea, { target: { value: "@bar" } })
    await waitFor(() => expect(searchFiles).toHaveBeenCalledWith("bar"))
    expect(searchFiles).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByText("bar.ts")).toBeInTheDocument())
  })

  it("Enter inside the picker inserts the selected file by its name and closes the picker", async () => {
    const user = userEvent.setup()
    const searchFiles = vi.fn().mockResolvedValue([
      { path: "src/foo.ts", name: "foo.ts" },
    ])
    render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("foo.ts")).toBeInTheDocument())
    await user.keyboard("{Enter}")
    expect(textarea.value).toBe("@foo.ts ")
    expect(screen.queryByRole("listbox")).toBeNull()
  })

  it("ArrowDown / ArrowUp move the active hit", async () => {
    const user = userEvent.setup()
    const searchFiles = vi.fn().mockResolvedValue([
      { path: "src/foo.ts", name: "foo.ts" },
      { path: "src/bar.ts", name: "bar.ts" },
    ])
    render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />,
    )
    const textarea = screen.getByRole("textbox")
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("foo.ts")).toBeInTheDocument())
    await user.keyboard("{ArrowDown}")
    await user.keyboard("{Enter}")
    expect((textarea as HTMLTextAreaElement).value).toBe("@bar.ts ")
  })

  it("scrolls the active row into view on arrow-key nav but not on hover", async () => {
    const user = userEvent.setup()
    const searchFiles = vi.fn().mockResolvedValue([
      { path: "src/a.ts", name: "a.ts" },
      { path: "src/b.ts", name: "b.ts" },
      { path: "src/c.ts", name: "c.ts" },
    ])
    // jsdom has no scrollIntoView; install a recording stub so the effect's
    // typeof guard passes and we can see which element it scrolled.
    const proto = Element.prototype as { scrollIntoView?: (opts?: unknown) => void }
    const original = proto.scrollIntoView
    const scrolled: Array<{ el: Element; opts: unknown }> = []
    proto.scrollIntoView = function (this: Element, opts?: unknown) {
      scrolled.push({ el: this, opts })
    }
    try {
      render(
        <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />,
      )
      await user.type(screen.getByRole("textbox"), "@a")
      await waitFor(() => expect(screen.getByText("b.ts")).toBeInTheDocument())
      scrolled.length = 0
      await user.keyboard("{ArrowDown}")
      expect(scrolled).toHaveLength(1)
      expect(scrolled[0]!.opts).toEqual({ block: "nearest" })
      expect(scrolled[0]!.el.getAttribute("aria-selected")).toBe("true")
      expect(scrolled[0]!.el.textContent).toContain("b.ts")

      scrolled.length = 0
      const lastRow = screen.getByText("c.ts").closest("li")!
      // mouseMove first: arrow keys suppress hover until the pointer really
      // moves, so a bare mouseEnter is the scroll-synthesized kind we ignore.
      fireEvent.mouseMove(lastRow, { clientX: 10, clientY: 90 })
      fireEvent.mouseEnter(lastRow)
      expect(lastRow.getAttribute("aria-selected")).toBe("true")
      expect(scrolled).toHaveLength(0)
    } finally {
      if (original) proto.scrollIntoView = original
      else delete proto.scrollIntoView
    }
  })

  it("does not scroll on hover after an arrow press that changed no index", async () => {
    const user = userEvent.setup()
    const searchFiles = vi.fn().mockResolvedValue([
      { path: "src/a.ts", name: "a.ts" },
      { path: "src/b.ts", name: "b.ts" },
      { path: "src/c.ts", name: "c.ts" },
    ])
    const proto = Element.prototype as { scrollIntoView?: (opts?: unknown) => void }
    const original = proto.scrollIntoView
    const scrolled: Array<{ el: Element; opts: unknown }> = []
    proto.scrollIntoView = function (this: Element, opts?: unknown) {
      scrolled.push({ el: this, opts })
    }
    try {
      render(
        <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />,
      )
      await user.type(screen.getByRole("textbox"), "@a")
      await waitFor(() => expect(screen.getByText("b.ts")).toBeInTheDocument())
      scrolled.length = 0
      // The file-hits popover only handles Up/Down/Enter/Tab/Escape:
      // ArrowRight sets the keyboard-nav flag but changes no index, so the
      // scroll effect never runs to consume it.
      await user.keyboard("{ArrowRight}")
      expect(scrolled).toHaveLength(0)
      const lastRow = screen.getByText("c.ts").closest("li")!
      fireEvent.mouseMove(lastRow, { clientX: 10, clientY: 90 })
      fireEvent.mouseEnter(lastRow)
      expect(lastRow.getAttribute("aria-selected")).toBe("true")
      expect(scrolled).toHaveLength(0)
    } finally {
      if (original) proto.scrollIntoView = original
      else delete proto.scrollIntoView
    }
  })

  it("ignores the mouseenter a scroll fires under a resting cursor", async () => {
    const user = userEvent.setup()
    const searchFiles = vi.fn().mockResolvedValue([
      { path: "src/a.ts", name: "a.ts" },
      { path: "src/b.ts", name: "b.ts" },
      { path: "src/c.ts", name: "c.ts" },
    ])
    render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />,
    )
    await user.type(screen.getByRole("textbox"), "@a")
    await waitFor(() => expect(screen.getByText("b.ts")).toBeInTheDocument())

    // Park the cursor on the last row, then drive selection with the keyboard.
    const lastRow = screen.getByText("c.ts").closest("li")!
    fireEvent.mouseMove(lastRow, { clientX: 10, clientY: 90 })
    fireEvent.mouseEnter(lastRow)
    expect(lastRow.getAttribute("aria-selected")).toBe("true")

    await user.keyboard("{ArrowDown}")
    const firstRow = screen.getByText("a.ts").closest("li")!
    expect(firstRow.getAttribute("aria-selected")).toBe("true")

    // scrollIntoView slid a different row under the stationary pointer: the
    // browser re-fires mouseenter, and Blink's post-scroll synthetic mousemove
    // repeats the last real coordinates. Neither is user intent, so the
    // keyboard's selection must survive both.
    fireEvent.mouseMove(lastRow, { clientX: 10, clientY: 90 })
    fireEvent.mouseEnter(lastRow)
    expect(firstRow.getAttribute("aria-selected")).toBe("true")
    expect(lastRow.getAttribute("aria-selected")).toBe("false")

    // A real pointer move hands control back to the mouse.
    fireEvent.mouseMove(lastRow, { clientX: 10, clientY: 91 })
    fireEvent.mouseEnter(lastRow)
    expect(lastRow.getAttribute("aria-selected")).toBe("true")
  })

  it("Click on a hit inserts that file", async () => {
    const user = userEvent.setup()
    const searchFiles = vi.fn().mockResolvedValue([
      { path: "src/foo.ts", name: "foo.ts" },
      { path: "src/bar.ts", name: "bar.ts" },
    ])
    render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />,
    )
    await enterFilesCategory(user, screen.getByRole("textbox"))
    await waitFor(() => expect(screen.getByText("bar.ts")).toBeInTheDocument())
    await user.click(screen.getByText("bar.ts"))
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("@bar.ts ")
  })

  it("Escape closes the picker without inserting", async () => {
    const user = userEvent.setup()
    const searchFiles = vi.fn().mockResolvedValue([
      { path: "src/foo.ts", name: "foo.ts" },
    ])
    render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "@")
    await waitFor(() => expect(screen.getByRole("listbox")).toBeInTheDocument())
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("listbox")).toBeNull()
    expect(textarea.value).toBe("@")
  })

  it("Send forwards the inserted mention paths to onSend", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    const searchFiles = vi.fn().mockResolvedValue([
      { path: "src/foo.ts", name: "foo.ts" },
    ])
    render(
      <PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} searchFiles={searchFiles} />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("foo.ts")).toBeInTheDocument())
    await user.keyboard("{Enter}") // pick foo.ts
    await user.type(textarea, "explain this")
    await user.keyboard("{Enter}")
    expect(onSend).toHaveBeenCalledWith("@src/foo.ts explain this", ["src/foo.ts"], undefined, undefined)
  })

  it("does not pass mentions when the inserted @path was deleted before Send", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    const searchFiles = vi.fn().mockResolvedValue([
      { path: "src/foo.ts", name: "foo.ts" },
    ])
    render(
      <PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} searchFiles={searchFiles} />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("foo.ts")).toBeInTheDocument())
    await user.keyboard("{Enter}") // inserts "@foo.ts "
    await user.clear(textarea)
    await user.type(textarea, "no files here")
    await user.keyboard("{Enter}")
    expect(onSend).toHaveBeenCalledWith("no files here", undefined, undefined, undefined)
  })

  it("does not open the picker when searchFiles is not provided", async () => {
    const user = userEvent.setup()
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} />)
    await user.type(screen.getByRole("textbox"), "@foo")
    expect(screen.queryByRole("listbox")).toBeNull()
  })
})

describe("PromptBox @ folder browser (drill-down)", () => {
  const makeBrowser = () => {
    const searchFiles = vi.fn().mockResolvedValue([])
    const listDir = vi.fn().mockImplementation(async (path: string) => {
      if (path === "") return [
        { name: "src", path: "src", kind: "folder" },
        { name: "README.md", path: "README.md", kind: "file" },
      ]
      if (path === "src") return [
        { name: "chat", path: "src/chat", kind: "folder" },
        { name: "server.ts", path: "src/server.ts", kind: "file" },
      ]
      return []
    })
    return { searchFiles, listDir }
  }

  it("shows the project root (folders + files) with a breadcrumb after picking Files", async () => {
    const user = userEvent.setup()
    const { searchFiles, listDir } = makeBrowser()
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} listDir={listDir} />)
    await enterFilesCategory(user, screen.getByRole("textbox"))
    await waitFor(() => expect(listDir).toHaveBeenCalledWith(""))
    await waitFor(() => expect(screen.getByText("src")).toBeInTheDocument())
    expect(screen.getByText("README.md")).toBeInTheDocument()
    expect(screen.getByText("Project root")).toBeInTheDocument()
  })

  it("drills into a folder on Enter, listing its children — and never inserts the folder", async () => {
    const user = userEvent.setup()
    const { searchFiles, listDir } = makeBrowser()
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} listDir={listDir} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("src")).toBeInTheDocument())
    await user.keyboard("{Enter}") // src is first (folder) → drills in
    await waitFor(() => expect(listDir).toHaveBeenCalledWith("src"))
    await waitFor(() => expect(screen.getByText("server.ts")).toBeInTheDocument())
    expect(screen.getByText("chat")).toBeInTheDocument()
    // Folder was navigated, never inserted as a mention.
    expect(textarea.value).toBe("@")
  })

  it("ArrowRight also drills into the highlighted folder", async () => {
    const user = userEvent.setup()
    const { searchFiles, listDir } = makeBrowser()
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} listDir={listDir} />)
    await enterFilesCategory(user, screen.getByRole("textbox"))
    await waitFor(() => expect(screen.getByText("src")).toBeInTheDocument())
    await user.keyboard("{ArrowRight}")
    await waitFor(() => expect(listDir).toHaveBeenCalledWith("src"))
    expect(screen.getByText("server.ts")).toBeInTheDocument()
  })

  it("inserts a file (the only selectable leaf) and closes the picker", async () => {
    const user = userEvent.setup()
    const { searchFiles, listDir } = makeBrowser()
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} listDir={listDir} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("README.md")).toBeInTheDocument())
    await user.click(screen.getByText("README.md"))
    expect(textarea.value).toBe("@README.md ")
    expect(screen.queryByText("Project root")).toBeNull()
  })

  it("goes back up a level via the breadcrumb button", async () => {
    const user = userEvent.setup()
    const { searchFiles, listDir } = makeBrowser()
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} listDir={listDir} />)
    await enterFilesCategory(user, screen.getByRole("textbox"))
    await waitFor(() => expect(screen.getByText("src")).toBeInTheDocument())
    await user.keyboard("{Enter}") // into src
    await waitFor(() => expect(screen.getByText("server.ts")).toBeInTheDocument())
    await user.click(screen.getByRole("button", { name: /Go up a folder/i }))
    await waitFor(() => expect(screen.getByText("README.md")).toBeInTheDocument())
  })

  it("typing a query switches from the browser to the flat file search", async () => {
    const user = userEvent.setup()
    const { listDir } = makeBrowser()
    const searchFiles = vi.fn().mockResolvedValue([{ path: "src/foo.ts", name: "foo.ts" }])
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} listDir={listDir} />)
    const textarea = screen.getByRole("textbox")
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("src")).toBeInTheDocument()) // browser
    await user.type(textarea, "foo")
    await waitFor(() => expect(searchFiles).toHaveBeenCalledWith("foo"))
    await waitFor(() => expect(screen.getByText("foo.ts")).toBeInTheDocument())
    expect(screen.queryByText("Project root")).toBeNull()
  })

  it("falls back to the flat search when no listDir is provided", async () => {
    const user = userEvent.setup()
    const searchFiles = vi.fn().mockResolvedValue([{ path: "src/foo.ts", name: "foo.ts" }])
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />)
    await enterFilesCategory(user, screen.getByRole("textbox"))
    await waitFor(() => expect(screen.getByText("foo.ts")).toBeInTheDocument())
    expect(screen.queryByText("Project root")).toBeNull()
  })
})

describe("PromptBox Past Chats grouping", () => {
  const DAY = 86_400_000
  /** Type `@`, then ArrowDown+Enter to choose the "Past Chats" category. */
  async function openPastChats(user: ReturnType<typeof userEvent.setup>, target: Element) {
    await user.type(target, "@")
    await waitFor(() => expect(screen.getByText("Past Chats")).toBeInTheDocument())
    await user.keyboard("{ArrowDown}{Enter}")
  }

  it("groups conversations by recency under section headers, omitting empty buckets", async () => {
    const user = userEvent.setup()
    const now = Date.now()
    const conversations = [
      { id: "a", title: "recent chat", updatedAt: now - 60_000 },
      { id: "b", title: "mid chat", updatedAt: now - 15 * DAY },
      { id: "c", title: "ancient chat", updatedAt: now - 60 * DAY },
    ]
    render(
      <PromptBox
        busy={false}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        searchFiles={vi.fn().mockResolvedValue([])}
        conversations={conversations}
        onOpenConversation={vi.fn()}
      />,
    )
    await openPastChats(user, screen.getByRole("textbox"))
    await waitFor(() => expect(screen.getByText("recent chat")).toBeInTheDocument())
    expect(screen.getByText("Today")).toBeInTheDocument()
    expect(screen.getByText("Previous 30 Days")).toBeInTheDocument()
    expect(screen.getByText("Older")).toBeInTheDocument()
    expect(screen.getByText("mid chat")).toBeInTheDocument()
    expect(screen.getByText("ancient chat")).toBeInTheDocument()
    // Buckets with no conversations are not rendered.
    expect(screen.queryByText("Yesterday")).toBeNull()
    expect(screen.queryByText("Previous 7 Days")).toBeNull()
  })

  it("keyboard nav crosses group boundaries and selects the right conversation", async () => {
    const user = userEvent.setup()
    const now = Date.now()
    const conversations = [
      { id: "a", title: "recent chat", updatedAt: now - 60_000 }, // Today, flat index 0
      { id: "c", title: "ancient chat", updatedAt: now - 60 * DAY }, // Older, flat index 1
    ]
    render(
      <PromptBox
        busy={false}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        searchFiles={vi.fn().mockResolvedValue([])}
        conversations={conversations}
        onOpenConversation={vi.fn()}
      />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await openPastChats(user, textarea)
    await waitFor(() => expect(screen.getByText("recent chat")).toBeInTheDocument())
    // index 0 = recent (Today); ArrowDown crosses into Older to index 1 = ancient.
    await user.keyboard("{ArrowDown}{Enter}")
    expect(textarea.value).toBe("@ancient\u00A0chat ")
  })

  it("omits the active conversation and shows updated time in chat rows", async () => {
    const user = userEvent.setup()
    const now = Date.now()
    const conversations = [
      { id: "active", title: "Current chat", updatedAt: now },
      { id: "past", title: "Previous chat", updatedAt: now - 2 * 60 * 60_000 },
    ]
    render(
      <PromptBox
        busy={false}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        searchFiles={vi.fn().mockResolvedValue([])}
        conversations={conversations}
        activeConversationID="active"
      />,
    )
    await openPastChats(user, screen.getByRole("textbox"))
    await waitFor(() => expect(screen.getByText("Previous chat")).toBeInTheDocument())
    expect(screen.queryByText("Current chat")).toBeNull()
    expect(screen.getByText("2h ago")).toBeInTheDocument()
  })

  it("binds each restored conversation chip to its own id regardless of order", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(
      <PromptBox
        busy={false}
        onSend={onSend}
        onAbort={vi.fn()}
        searchFiles={vi.fn().mockResolvedValue([])}
        initial={{
          // Chip B was inserted first, chip A ahead of it in the text, and
          // chip B was then removed during the edit — so the pair order
          // (insertion) never matched the text order. Index pairing against
          // the text used to bind chat:A to conv-b here.
          text: "@chat:A keep this",
          conversationMentions: [
            { label: "chat:B", id: "conv-b" },
            { label: "chat:A", id: "conv-a" },
          ],
        }}
      />,
    )
    await user.click(screen.getByRole("button", { name: "Send" }))
    expect(onSend).toHaveBeenCalledWith(
      "@chat:A keep this",
      undefined,
      undefined,
      [{ label: "chat:A", id: "conv-a" }],
    )
  })

  it("keeps Enter from submitting while the empty Past Chats list is open", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(
      <PromptBox
        busy={false}
        onSend={onSend}
        onAbort={vi.fn()}
        searchFiles={vi.fn().mockResolvedValue([])}
        conversations={[{ id: "active", title: "Current chat", updatedAt: Date.now() }]}
        activeConversationID="active"
      />,
    )
    await openPastChats(user, screen.getByRole("textbox"))
    await waitFor(() => expect(screen.getByText("No past chats")).toBeInTheDocument())
    await user.keyboard("{Enter}")
    expect(onSend).not.toHaveBeenCalled()
  })
})

describe("PromptBox mention pills (#841)", () => {
  const NBSP = "\u00A0"
  const views = [
    { path: "src/chat/view.ts", name: "view.ts" },
    { path: "src/inline/view.ts", name: "view.ts" },
  ]

  it("tells two picked files of one name apart by their folders and sends both paths whole", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(<PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} searchFiles={vi.fn().mockResolvedValue(views)} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("src/chat/view.ts")).toBeInTheDocument())
    await user.keyboard("{Enter}")
    expect(textarea.value).toBe("@view.ts ")
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("src/inline/view.ts")).toBeInTheDocument())
    await user.keyboard("{ArrowDown}{Enter}")
    expect(textarea.value).toBe("@chat/view.ts @inline/view.ts ")
    await user.type(textarea, "diff{Enter}")
    expect(onSend).toHaveBeenCalledWith(
      "@src/chat/view.ts @src/inline/view.ts diff",
      ["src/chat/view.ts", "src/inline/view.ts"],
      undefined,
      undefined,
    )
  })

  it("shows a picked chat by its title and sends it under its saved label", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(
      <PromptBox
        busy={false}
        onSend={onSend}
        onAbort={vi.fn()}
        searchFiles={vi.fn().mockResolvedValue([])}
        conversations={[{ id: "c2", title: "Fix the stuck Thinking when a prompt is refused", updatedAt: Date.now() - 60_000 }]}
      />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "@")
    await waitFor(() => expect(screen.getByText("Past Chats")).toBeInTheDocument())
    await user.keyboard("{ArrowDown}{Enter}")
    await waitFor(() => expect(screen.getByText("Fix the stuck Thinking when a prompt is refused")).toBeInTheDocument())
    await user.keyboard("{Enter}")
    expect(textarea.value).toBe(`@Fix${NBSP}the${NBSP}stuck${NBSP}Thinking\u2026 `)
    await user.type(textarea, "again{Enter}")
    expect(onSend).toHaveBeenCalledWith(
      "@chat:Fix_the_stuck_Thinking_when_a_prompt_is_refused again",
      undefined,
      undefined,
      [{ label: "chat:Fix_the_stuck_Thinking_when_a_prompt_is_refused", id: "c2" }],
    )
  })

  it("opens a sent prompt for editing with short names and saves it as it was saved", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    const saved = "compare @src/chat/view.ts with @src/inline/view.ts"
    render(
      <PromptBox
        busy={false}
        onSend={onSend}
        onAbort={vi.fn()}
        variant="edit"
        initial={{ text: saved, mentions: ["src/chat/view.ts", "src/inline/view.ts"] }}
      />,
    )
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("compare @chat/view.ts with @inline/view.ts")
    await user.click(screen.getByRole("button", { name: "Save & regenerate" }))
    expect(onSend).toHaveBeenCalledWith(saved, ["src/chat/view.ts", "src/inline/view.ts"], undefined, undefined)
  })

  // `/undo` hands the prompt back as it was saved, with what it mentions.
  it("takes a prompt the host restores with its mentions, as pills that are sent again", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    const { container } = render(
      <PromptBox
        busy={false}
        onSend={onSend}
        onAbort={vi.fn()}
        inject={{ text: "@src/foo.ts fix it", nonce: 1, mode: "set", mentions: ["src/foo.ts"] }}
      />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    expect(textarea.value).toBe("@foo.ts fix it")
    expect(container.querySelector(".mention-chip")?.textContent).toBe("@foo.ts")
    await user.type(textarea, "{Enter}")
    expect(onSend).toHaveBeenCalledWith("@src/foo.ts fix it", ["src/foo.ts"], undefined, undefined)
  })

  it("adds a selection sent from the editor as a pill that keeps its lines", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(
      <PromptBox
        busy={false}
        onSend={onSend}
        onAbort={vi.fn()}
        inject={{ text: "@src/foo.ts#L5-9 ", nonce: 1, mode: "append" }}
        injectMention="src/foo.ts#L5-9"
      />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    expect(textarea.value).toBe("@foo.ts#L5-9 ")
    await user.type(textarea, "why{Enter}")
    expect(onSend).toHaveBeenCalledWith("@src/foo.ts#L5-9 why", ["src/foo.ts#L5-9"], undefined, undefined)
  })

  async function pickFoo() {
    const user = userEvent.setup()
    const view = render(
      <PromptBox
        busy={false}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        searchFiles={vi.fn().mockResolvedValue([{ path: "src/foo.ts", name: "foo.ts" }])}
      />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("src/foo.ts")).toBeInTheDocument())
    await user.keyboard("{Enter}")
    const chip = () => view.container.querySelector(".promptbox-backdrop .mention-chip") as HTMLElement
    const select = (start: number, end = start) => {
      textarea.setSelectionRange(start, end)
      fireEvent(document, new Event("selectionchange"))
    }
    return { ...view, user, textarea, chip, select }
  }

  it("draws a pill behind the textarea: the icon in the place of the `@`, the folder of a shared name", async () => {
    const user = userEvent.setup()
    const { container } = render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={vi.fn().mockResolvedValue(views)} />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("src/chat/view.ts")).toBeInTheDocument())
    await user.keyboard("{Enter}")
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("src/inline/view.ts")).toBeInTheDocument())
    await user.keyboard("{ArrowDown}{Enter}")
    const backdrop = container.querySelector(".promptbox-backdrop")!
    const chips = [...backdrop.querySelectorAll(".mention-chip")]
    expect(chips.map((c) => c.querySelector(".mention-lead .mention-dir")?.textContent)).toEqual(["chat/", "inline/"])
    for (const chip of chips) expect(chip.querySelector(".mention-lead .mention-at .codicon-file-code")).not.toBeNull()
    // Whatever a pill draws, the layer holds the textarea's characters and no
    // other: the two must wrap alike.
    expect(backdrop.textContent).toBe(textarea.value + "\n")
  })

  // The textarea paints nothing where a pill's lead shows through it, a caret
  // and a selection included.
  it("draws a pill the selection reaches into as its bare text, and as a pill again once the selection has left", async () => {
    const { textarea, chip, select } = await pickFoo()
    expect(textarea.value).toBe("@foo.ts ")
    expect(chip().querySelector(".mention-lead")).not.toBeNull()
    select(3)
    expect(chip()).toHaveClass("is-open")
    expect(chip().querySelector(".mention-lead")).toBeNull()
    expect(chip().textContent).toBe("@foo.ts")
    // Beside the pill, at either end, is not in it.
    select(7)
    expect(chip().querySelector(".mention-lead")).not.toBeNull()
    select(0)
    expect(chip().querySelector(".mention-lead")).not.toBeNull()
    select(5, 8)
    expect(chip()).toHaveClass("is-open")
    // Without focus the textarea shows no selection.
    fireEvent.blur(textarea)
    expect(chip().querySelector(".mention-lead")).not.toBeNull()
  })

  // jsdom lays nothing out, so the lead's box is given. What is pinned is the
  // wiring: the windows are cut on every commit and again when the textarea scrolls.
  it("cuts a window in the textarea over a pill's lead, moves it on scroll and closes it with the pill", async () => {
    let top = 6
    const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
      if (!this.classList.contains("mention-lead")) return [] as unknown as DOMRectList
      return [{ left: 8, top, right: 19.86, bottom: top + 15 }] as unknown as DOMRectList
    })
    try {
      const { textarea, select } = await pickFoo()
      expect(textarea.style.getPropertyValue("mask-position")).toBe("0 0, 9px 6px")
      top = -9
      fireEvent.scroll(textarea)
      expect(textarea.style.getPropertyValue("mask-position")).toBe("0 0, 9px -9px")
      // An open pill has no lead: the textarea paints all of it again.
      select(3)
      expect(textarea.style.getPropertyValue("mask-image")).toBe("")
    } finally {
      rects.mockRestore()
    }
  })

  it("keeps the icon on a pill Backspace has armed", async () => {
    const { user, chip } = await pickFoo()
    await user.keyboard("{Backspace}")
    expect(chip()).toHaveClass("mention-chip-selected")
    expect(chip().querySelector(".mention-lead .codicon")).not.toBeNull()
  })

  // The pill is paint behind the textarea, so the hover is the textarea's.
  it("names the pill under the pointer in the textarea's title, and only while the pointer is on it", async () => {
    const { textarea, chip } = await pickFoo()
    const box = { left: 20, top: 6, right: 80, bottom: 21 }
    chip().getClientRects = () => [box] as unknown as DOMRectList
    fireEvent.mouseMove(textarea, { clientX: 40, clientY: 12 })
    expect(textarea.title).toBe("src/foo.ts")
    fireEvent.mouseMove(textarea, { clientX: 140, clientY: 12 })
    expect(textarea.title).toBe("")
    fireEvent.mouseMove(textarea, { clientX: 40, clientY: 12 })
    fireEvent.mouseLeave(textarea)
    expect(textarea.title).toBe("")
  })

  // The draft's `@view.ts` and the recalled prompt's are two files. Labels
  // kept in one pile would send the draft with the recalled prompt's file.
  it("comes back from history to a draft whose pills still stand for its own files", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(
      <PromptBox
        busy={false}
        onSend={onSend}
        onAbort={vi.fn()}
        searchFiles={vi.fn().mockResolvedValue([views[0]])}
        history={[{ text: "look @src/inline/view.ts", mentions: ["src/inline/view.ts"] }]}
      />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("src/chat/view.ts")).toBeInTheDocument())
    await user.keyboard("{Enter}")
    expect(textarea.value).toBe("@view.ts ")
    await user.keyboard("{ArrowUp}")
    expect(textarea.value).toBe("look @view.ts")
    await user.keyboard("{ArrowDown}")
    expect(textarea.value).toBe("@view.ts ")
    await user.keyboard("{Enter}")
    expect(onSend).toHaveBeenCalledWith("@src/chat/view.ts", ["src/chat/view.ts"], undefined, undefined)
  })
})

describe("findMentionRanges", () => {
  it("returns empty for plain text", () => {
    expect(findMentionRanges("hello world", new Set())).toEqual([])
  })

  it("returns the @path range when bounded by whitespace", () => {
    expect(findMentionRanges("look @src/foo.ts please", new Set(["src/foo.ts"]))).toEqual([
      { start: 5, end: 16 },
    ])
  })

  it("returns the range even when @ is glued to a preceding non-whitespace char", () => {
    expect(findMentionRanges("look@src/foo.ts please", new Set(["src/foo.ts"]))).toEqual([
      { start: 4, end: 15 },
    ])
  })

  it("returns multiple ranges sorted by start", () => {
    const ranges = findMentionRanges("@a.ts and @b.ts", new Set(["a.ts", "b.ts"]))
    expect(ranges).toEqual([
      { start: 0, end: 5 },
      { start: 10, end: 15 },
    ])
  })

  it("ignores @path that is glued to another word", () => {
    expect(findMentionRanges("@foo.tsx", new Set(["foo.ts"]))).toEqual([])
  })

  it("ignores unknown @tokens", () => {
    expect(findMentionRanges("@a.ts and @unknown.ts", new Set(["a.ts"]))).toEqual([{ start: 0, end: 5 }])
  })

  // `src/foo.ts` begins `src/foo.tsx`: its first match sits inside the longer
  // token and fails the boundary check, and the scan has to go on past it.
  it("finds a label past an occurrence inside a longer one that begins like it", () => {
    expect(findMentionRanges("@src/foo.tsx and @src/foo.ts", new Set(["src/foo.tsx", "src/foo.ts"]))).toEqual([
      { start: 0, end: 12 },
      { start: 17, end: 28 },
    ])
  })

  // A label may hold whitespace, so a shorter one can end where a longer one
  // goes on. Whichever the set listed first used to win.
  it("takes the longer of two labels that match at one place", () => {
    for (const known of [["docs/My", "docs/My File.md"], ["docs/My File.md", "docs/My"]]) {
      expect(findMentionRanges("see @docs/My File.md now", new Set(known))).toEqual([{ start: 4, end: 20 }])
    }
  })

  it("matches @path at end of string", () => {
    expect(findMentionRanges("see @x.ts", new Set(["x.ts"]))).toEqual([
      { start: 4, end: 9 },
    ])
  })

  it("does not return overlapping ranges (longer paths win)", () => {
    // If both "a.ts" and "src/a.ts" are known and "@src/a.ts" appears,
    // we should return one range, not two overlapping ones.
    const ranges = findMentionRanges("@src/a.ts", new Set(["src/a.ts"]))
    expect(ranges).toEqual([{ start: 0, end: 9 }])
  })
})

describe("PromptBox mention chip rendering", () => {
  it("renders a .mention-chip span around the inserted @path", async () => {
    const user = userEvent.setup()
    const searchFiles = vi.fn().mockResolvedValue([
      { path: "src/foo.ts", name: "foo.ts" },
    ])
    const { container } = render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />,
    )
    await enterFilesCategory(user, screen.getByRole("textbox"))
    await waitFor(() => expect(screen.getByText("foo.ts")).toBeInTheDocument())
    await user.keyboard("{Enter}")
    const chip = container.querySelector(".mention-chip")
    expect(chip).not.toBeNull()
    expect(chip!.textContent).toBe("@foo.ts")
  })

  it("renders multiple chips when multiple mentions are inserted", async () => {
    const user = userEvent.setup()
    const searchFiles = vi.fn().mockImplementation(async (q: string) => {
      if (q === "ba") return [{ path: "src/bar.ts", name: "bar.ts" }]
      return [
        { path: "src/foo.ts", name: "foo.ts" },
        { path: "src/bar.ts", name: "bar.ts" },
      ]
    })
    const { container } = render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("foo.ts")).toBeInTheDocument())
    await user.keyboard("{Enter}") // foo.ts
    await user.type(textarea, "@ba")
    await waitFor(() => expect(screen.getByText("bar.ts")).toBeInTheDocument())
    await user.keyboard("{Enter}") // bar.ts
    const chips = container.querySelectorAll(".mention-chip")
    expect(chips).toHaveLength(2)
    expect(Array.from(chips).map((c) => c.textContent).sort()).toEqual(["@bar.ts", "@foo.ts"])
  })

  it("removes a chip when the @path text is deleted", async () => {
    const user = userEvent.setup()
    const searchFiles = vi.fn().mockResolvedValue([
      { path: "src/foo.ts", name: "foo.ts" },
    ])
    const { container } = render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("foo.ts")).toBeInTheDocument())
    await user.keyboard("{Enter}")
    expect(container.querySelector(".mention-chip")).not.toBeNull()
    await user.clear(textarea)
    expect(container.querySelector(".mention-chip")).toBeNull()
  })

  it("renders the backdrop layer with aria-hidden so screen readers ignore it", () => {
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} />)
    const backdrop = container.querySelector(".promptbox-backdrop")
    expect(backdrop).not.toBeNull()
    expect(backdrop!.getAttribute("aria-hidden")).toBe("true")
  })

  it("highlights a typed URL in the backdrop, excluding trailing punctuation", async () => {
    const user = userEvent.setup()
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} />)
    await user.type(screen.getByRole("textbox"), "see https://example.com. ok")
    const token = container.querySelector(".promptbox-backdrop .link-token")
    expect(token).not.toBeNull()
    expect(token!.textContent).toBe("https://example.com")
  })

  it("opens the URL under the caret on Cmd/Ctrl+Click", async () => {
    const user = userEvent.setup()
    const onOpenLink = vi.fn()
    render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} onOpenLink={onOpenLink} />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "see https://example.com. ok")
    // By click time the browser has placed the caret at the clicked spot;
    // jsdom has no layout, so position the caret explicitly.
    textarea.setSelectionRange(10, 10)
    fireEvent.click(textarea, { metaKey: true })
    expect(onOpenLink).toHaveBeenCalledWith("https://example.com")

    onOpenLink.mockClear()
    fireEvent.click(textarea, { ctrlKey: true })
    expect(onOpenLink).toHaveBeenCalledWith("https://example.com")
  })

  it("does not open on plain click, caret outside the URL, or a drag selection", async () => {
    const user = userEvent.setup()
    const onOpenLink = vi.fn()
    render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} onOpenLink={onOpenLink} />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "see https://example.com. ok")
    textarea.setSelectionRange(10, 10)
    fireEvent.click(textarea)
    textarea.setSelectionRange(1, 1)
    fireEvent.click(textarea, { metaKey: true })
    textarea.setSelectionRange(5, 12)
    fireEvent.click(textarea, { metaKey: true })
    expect(onOpenLink).not.toHaveBeenCalled()
  })
})

describe("findChipAtCaret", () => {
  it("returns the chip when caret is right at chip end (no trailing space)", () => {
    const known = new Set(["src/foo.ts"])
    expect(findChipAtCaret("@src/foo.ts", 11, known)).toEqual({
      start: 0,
      end: 11,
      trailingSpace: false,
    })
  })

  it("returns the chip when caret is one past the chip with a trailing space", () => {
    const known = new Set(["src/foo.ts"])
    expect(findChipAtCaret("@src/foo.ts ", 12, known)).toEqual({
      start: 0,
      end: 11,
      trailingSpace: true,
    })
  })

  it("returns undefined when caret is inside the chip", () => {
    expect(findChipAtCaret("@src/foo.ts", 5, new Set(["src/foo.ts"]))).toBeUndefined()
  })

  it("returns undefined when caret is two past the chip", () => {
    expect(findChipAtCaret("@src/foo.ts  here", 13, new Set(["src/foo.ts"]))).toBeUndefined()
  })

  it("returns undefined for plain text", () => {
    expect(findChipAtCaret("hello world", 5, new Set())).toBeUndefined()
  })

  it("matches the right chip when there are several", () => {
    const known = new Set(["a.ts", "b.ts"])
    // text: "@a.ts @b.ts" ; caret 5 = right at end of @a.ts (no trailing space view)
    expect(findChipAtCaret("@a.ts @b.ts", 5, known)).toEqual({
      start: 0,
      end: 5,
      trailingSpace: false,
    })
    // caret 6 = one past end of @a.ts where char[5] is " " → trailingSpace true
    expect(findChipAtCaret("@a.ts @b.ts", 6, known)).toEqual({
      start: 0,
      end: 5,
      trailingSpace: true,
    })
    // caret 11 = end of @b.ts (no trailing space, end of string)
    expect(findChipAtCaret("@a.ts @b.ts", 11, known)).toEqual({
      start: 6,
      end: 11,
      trailingSpace: false,
    })
  })
})

describe("PromptBox two-step Backspace on chip", () => {
  async function setupChip() {
    const user = userEvent.setup()
    const onSend = vi.fn()
    const searchFiles = vi.fn().mockResolvedValue([
      { path: "src/foo.ts", name: "foo.ts" },
    ])
    const utils = render(
      <PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} searchFiles={searchFiles} />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await enterFilesCategory(user, textarea)
    await waitFor(() => expect(screen.getByText("foo.ts")).toBeInTheDocument())
    await user.keyboard("{Enter}") // text becomes "@foo.ts " (cursor at 8)
    return { user, onSend, textarea, ...utils }
  }

  it("first Backspace highlights the chip without deleting", async () => {
    const { user, textarea, container } = await setupChip()
    expect(textarea.value).toBe("@foo.ts ")
    await user.keyboard("{Backspace}")
    // Text unchanged
    expect(textarea.value).toBe("@foo.ts ")
    // Chip is now in the selected visual state
    expect(container.querySelector(".mention-chip-selected")).not.toBeNull()
  })

  it("second Backspace deletes the chip + its trailing space", async () => {
    const { user, textarea, container } = await setupChip()
    await user.keyboard("{Backspace}")
    expect(container.querySelector(".mention-chip-selected")).not.toBeNull()
    await user.keyboard("{Backspace}")
    expect(textarea.value).toBe("")
    expect(container.querySelector(".mention-chip")).toBeNull()
  })

  it("typing a non-Backspace key clears the selected chip without deleting", async () => {
    const { user, textarea, container } = await setupChip()
    await user.keyboard("{Backspace}")
    expect(container.querySelector(".mention-chip-selected")).not.toBeNull()
    await user.keyboard("a")
    expect(container.querySelector(".mention-chip-selected")).toBeNull()
    // The chip itself remains (still highlighted blue, just not "selected")
    expect(container.querySelector(".mention-chip")).not.toBeNull()
    expect(textarea.value).toBe("@foo.ts a")
  })

  it("Escape clears the selected chip and is consumed, not left for Esc-to-stop", async () => {
    const { user, container } = await setupChip()
    await user.keyboard("{Backspace}")
    expect(container.querySelector(".mention-chip-selected")).not.toBeNull()
    const seen: boolean[] = []
    const record = (e: KeyboardEvent) => {
      if (e.key === "Escape") seen.push(e.defaultPrevented)
    }
    window.addEventListener("keydown", record)
    try {
      await user.keyboard("{Escape}")
    } finally {
      window.removeEventListener("keydown", record)
    }
    expect(container.querySelector(".mention-chip-selected")).toBeNull()
    expect(seen).toEqual([true])
  })

  it("Backspace away from a chip deletes a single character normally", async () => {
    const { user, textarea } = await setupChip()
    await user.type(textarea, "abc")
    expect(textarea.value).toBe("@foo.ts abc")
    await user.keyboard("{Backspace}")
    expect(textarea.value).toBe("@foo.ts ab")
  })

  it("does not intercept Backspace when there is a real text selection", async () => {
    const { user, textarea } = await setupChip()
    await user.type(textarea, "x")
    // Select last char and press Backspace
    textarea.setSelectionRange(textarea.value.length - 1, textarea.value.length)
    await user.keyboard("{Backspace}")
    expect(textarea.value).toBe("@foo.ts ")
  })
})

describe("makeAttachmentLabel", () => {
  it("returns the filename unchanged when no collision", () => {
    expect(makeAttachmentLabel("foo.png", new Set())).toBe("foo.png")
  })

  it("replaces whitespace with underscores so the @token doesn't break", () => {
    expect(makeAttachmentLabel("my file.png", new Set())).toBe("my_file.png")
    expect(makeAttachmentLabel("a  b\tc.png", new Set())).toBe("a_b_c.png")
  })

  it("appends _2, _3 on collision while preserving the extension", () => {
    expect(makeAttachmentLabel("foo.png", new Set(["foo.png"]))).toBe("foo_2.png")
    expect(makeAttachmentLabel("foo.png", new Set(["foo.png", "foo_2.png"]))).toBe("foo_3.png")
  })

  it("works for files with no extension", () => {
    expect(makeAttachmentLabel("readme", new Set(["readme"]))).toBe("readme_2")
  })
})

describe("PromptBox attachments (inline @chip flow)", () => {
  function makeImage(name = "screen.png"): import("../../webview/src/protocol").Attachment {
    return {
      id: "att_1",
      mime: "image/png",
      filename: name,
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      bytes: 1024,
    }
  }
  function makePdf(name = "doc.pdf"): import("../../webview/src/protocol").Attachment {
    return {
      id: "att_2",
      mime: "application/pdf",
      filename: name,
      dataUrl: "data:application/pdf;base64,JVBERi0=",
      bytes: 5_000_000,
    }
  }

  it("renders the paperclip button only when attachFile is provided", () => {
    const { rerender } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} />)
    expect(screen.queryByRole("button", { name: /Attach/i })).toBeNull()
    rerender(
      <PromptBox
        busy={false}
        onSend={vi.fn()}
        onAbort={vi.fn()}
        attachFile={vi.fn().mockResolvedValue({ attachments: [] })}
      />,
    )
    expect(screen.getByRole("button", { name: /Attach/i })).toBeInTheDocument()
  })

  it("renders the inserted @filename as a .mention-chip in the backdrop", async () => {
    const user = userEvent.setup()
    const attachFile = vi.fn().mockResolvedValue({ attachments: [makePdf()] })
    const { container } = render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={attachFile} />,
    )
    await user.click(screen.getByRole("button", { name: /Attach/i }))
    await waitFor(() => expect(container.querySelector(".mention-chip")).not.toBeNull())
    expect(container.querySelector(".mention-chip")?.textContent).toBe("@doc.pdf")
  })

  it("multiple non-image attachments insert in order separated by spaces", async () => {
    const user = userEvent.setup()
    const attachFile = vi.fn().mockResolvedValue({
      attachments: [makePdf("first.pdf"), makePdf("second.pdf")],
    })
    const { container } = render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={attachFile} />,
    )
    await user.click(screen.getByRole("button", { name: /Attach/i }))
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await waitFor(() => expect(textarea.value).toBe("@first.pdf @second.pdf "))
    const chips = container.querySelectorAll(".mention-chip")
    expect(Array.from(chips).map((c) => c.textContent)).toEqual(["@first.pdf", "@second.pdf"])
  })

  it("inserts at the current caret position, not always at the end", async () => {
    const user = userEvent.setup()
    const attachFile = vi.fn().mockResolvedValue({ attachments: [makePdf()] })
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={attachFile} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "hello world")
    textarea.setSelectionRange(5, 5) // caret right after "hello"
    await user.click(screen.getByRole("button", { name: /Attach/i }))
    await waitFor(() => expect(textarea.value).toBe("hello @doc.pdf world"))
  })

  it("two non-image attachments with the same filename get disambiguated labels", async () => {
    const user = userEvent.setup()
    const attachFile = vi
      .fn()
      .mockResolvedValueOnce({ attachments: [makePdf("report.pdf")] })
      .mockResolvedValueOnce({ attachments: [makePdf("report.pdf")] })
    const { container } = render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={attachFile} />,
    )
    const attachBtn = screen.getByRole("button", { name: /Attach/i })
    await user.click(attachBtn)
    await waitFor(() => expect(container.querySelectorAll(".mention-chip")).toHaveLength(1))
    await user.click(attachBtn)
    await waitFor(() => expect(container.querySelectorAll(".mention-chip")).toHaveLength(2))
    const chipTexts = Array.from(container.querySelectorAll(".mention-chip")).map((c) => c.textContent)
    expect(chipTexts).toEqual(["@report.pdf", "@report_2.pdf"])
  })

  it("Send forwards the Attachment objects whose chips appear in text", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    const pdf = makePdf()
    const attachFile = vi.fn().mockResolvedValue({ attachments: [pdf] })
    render(<PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} attachFile={attachFile} />)
    await user.click(screen.getByRole("button", { name: /Attach/i }))
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await waitFor(() => expect(textarea.value).toContain("@doc.pdf"))
    await user.type(textarea, "what is this")
    await user.keyboard("{Enter}")
    expect(onSend).toHaveBeenCalledTimes(1)
    const args = onSend.mock.calls[0]
    expect(args?.[0]).toBe("@doc.pdf what is this")
    expect(args?.[1]).toBeUndefined()
    expect(args?.[2]).toEqual([pdf])
  })

  it("paperclip-uploaded images render as a thumbnail (no @chip text token)", async () => {
    const user = userEvent.setup()
    const attachFile = vi.fn().mockResolvedValue({ attachments: [makeImage()] })
    const { container } = render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={attachFile} />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.click(screen.getByRole("button", { name: /Attach/i }))
    await waitFor(() => expect(container.querySelector(".image-thumb")).not.toBeNull())
    // Image attachment goes to the thumbnail strip — no `@chip` text and no mention-chip
    expect(textarea.value).toBe("")
    expect(container.querySelector(".mention-chip")).toBeNull()
  })

  it("paperclip mixed (image + PDF) splits: image to thumbnail, PDF to @chip", async () => {
    const user = userEvent.setup()
    const attachFile = vi.fn().mockResolvedValue({
      attachments: [makeImage("shot.png"), makePdf("spec.pdf")],
    })
    const { container } = render(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={attachFile} />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.click(screen.getByRole("button", { name: /Attach/i }))
    await waitFor(() => expect(container.querySelector(".image-thumb")).not.toBeNull())
    expect(textarea.value).toBe("@spec.pdf ")
    expect(container.querySelectorAll(".mention-chip")).toHaveLength(1)
    expect(container.querySelectorAll(".image-thumb")).toHaveLength(1)
  })

  it("Send forwards a paperclip-uploaded image via the thumbnail flow", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    const img = makeImage()
    const attachFile = vi.fn().mockResolvedValue({ attachments: [img] })
    const { container } = render(
      <PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} attachFile={attachFile} />,
    )
    await user.click(screen.getByRole("button", { name: /Attach/i }))
    await waitFor(() => expect(container.querySelector(".image-thumb")).not.toBeNull())
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.click(textarea)
    await user.keyboard("describe this{Enter}")
    expect(onSend).toHaveBeenCalledTimes(1)
    const args = onSend.mock.calls[0]
    expect(args?.[0]).toBe("describe this")
    expect(args?.[2]).toEqual([img])
  })

  it("Send-button is enabled when only attachments (no text) are present", async () => {
    const user = userEvent.setup()
    const attachFile = vi.fn().mockResolvedValue({ attachments: [makeImage()] })
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={attachFile} />)
    expect((screen.getByRole("button", { name: /^Send$/ }) as HTMLButtonElement).disabled).toBe(true)
    await user.click(screen.getByRole("button", { name: /Attach/i }))
    await waitFor(() =>
      expect((screen.getByRole("button", { name: /^Send$/ }) as HTMLButtonElement).disabled).toBe(false),
    )
  })

  it("two-step Backspace removes a non-image attachment chip too", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    const attachFile = vi.fn().mockResolvedValue({ attachments: [makePdf()] })
    const { container } = render(
      <PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} attachFile={attachFile} />,
    )
    await user.click(screen.getByRole("button", { name: /Attach/i }))
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await waitFor(() => expect(textarea.value).toBe("@doc.pdf "))
    // Backspace once: highlight
    await user.keyboard("{Backspace}")
    expect(container.querySelector(".mention-chip-selected")).not.toBeNull()
    // Backspace again: deletes the chip
    await user.keyboard("{Backspace}")
    expect(container.querySelector(".mention-chip")).toBeNull()
    expect(textarea.value).toBe("")
  })

  it("if the non-image attachment chip is deleted, Send does NOT include the attachment", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    const attachFile = vi.fn().mockResolvedValue({ attachments: [makePdf()] })
    render(<PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} attachFile={attachFile} />)
    await user.click(screen.getByRole("button", { name: /Attach/i }))
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await waitFor(() => expect(textarea.value).toContain("@doc.pdf"))
    await user.clear(textarea)
    await user.type(textarea, "no attachments here")
    await user.keyboard("{Enter}")
    expect(onSend).toHaveBeenCalledWith("no attachments here", undefined, undefined, undefined)
  })

  it("renders an error message when attachFile returns one", async () => {
    const user = userEvent.setup()
    const attachFile = vi.fn().mockResolvedValue({
      attachments: [],
      error: "Skipped: huge.png (oversize)",
    })
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={attachFile} />)
    await user.click(screen.getByRole("button", { name: /Attach/i }))
    await waitFor(() => expect(screen.getByText(/oversize/i)).toBeInTheDocument())
  })
})


describe("PromptBox image paste from clipboard", () => {
  // Build a DataTransfer-shaped stub that matches what the helper reads.
  // jsdom's DataTransfer doesn't model clipboard items, so we hand-roll.
  function makePasteData(files: File[], text = ""): DataTransfer {
    const items = files.map((f) => ({
      kind: "file",
      type: f.type,
      getAsFile: () => f,
    }))
    return {
      items: {
        length: items.length,
        [Symbol.iterator]: function* () {
          for (const it of items) yield it
        },
        ...Object.fromEntries(items.map((it, i) => [i, it])),
      } as unknown as DataTransferItemList,
      files: { length: 0 } as unknown as FileList,
      getData: (kind: string) => (kind === "text/plain" ? text : ""),
    } as unknown as DataTransfer
  }

  function pasteEvent(data: DataTransfer): ClipboardEvent {
    const e = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent
    Object.defineProperty(e, "clipboardData", { value: data, configurable: true })
    return e
  }

  it("renders a pasted image as a thumbnail (no text in the textarea, no @chip)", async () => {
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    const file = new File([new Uint8Array(100)], "image.png", { type: "image/png" })
    textarea.dispatchEvent(pasteEvent(makePasteData([file])))
    await waitFor(() => expect(container.querySelector(".image-thumb")).not.toBeNull())
    // Textarea stays empty — no `@pasted-image.png` text token.
    expect(textarea.value).toBe("")
    // No mention-chip either.
    expect(container.querySelector(".mention-chip")).toBeNull()
    // The thumbnail has an <img> with the base64 data URL.
    const img = container.querySelector(".image-thumb img") as HTMLImageElement | null
    expect(img?.getAttribute("src")).toMatch(/^data:image\/png;base64,/)
  })

  it("filename + size live in the tooltip, never as visible text", async () => {
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    const file = new File([new Uint8Array(100)], "image.png", { type: "image/png" })
    textarea.dispatchEvent(pasteEvent(makePasteData([file])))
    await waitFor(() => expect(container.querySelector(".image-thumb")).not.toBeNull())
    const tile = container.querySelector(".image-thumb")!
    expect(tile.getAttribute("title")).toMatch(/pasted-image\.png/)
    expect(tile.textContent?.trim()).toBe("")
  })

  it("forwards the pasted attachment on submit", async () => {
    const onSend = vi.fn()
    const { container } = render(<PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} attachFile={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    const file = new File([new Uint8Array(100)], "image.png", { type: "image/png" })
    textarea.dispatchEvent(pasteEvent(makePasteData([file])))
    await waitFor(() => expect(container.querySelector(".image-thumb")).not.toBeNull())
    const user = userEvent.setup()
    await user.click(textarea)
    await user.keyboard("look at this{Enter}")
    expect(onSend).toHaveBeenCalledOnce()
    const [text, mentions, attachments] = onSend.mock.calls[0]!
    expect(text).toBe("look at this")
    expect(mentions).toBeUndefined()
    expect(attachments).toHaveLength(1)
    expect(attachments[0].mime).toBe("image/png")
    expect(attachments[0].dataUrl).toMatch(/^data:image\/png;base64,/)
  })

  it("clears the thumbnail strip after submit", async () => {
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    const file = new File([new Uint8Array(100)], "image.png", { type: "image/png" })
    textarea.dispatchEvent(pasteEvent(makePasteData([file])))
    await waitFor(() => expect(container.querySelector(".image-thumb")).not.toBeNull())
    const user = userEvent.setup()
    await user.click(textarea)
    await user.keyboard("ok{Enter}")
    await waitFor(() => expect(container.querySelector(".image-thumb")).toBeNull())
  })

  it("does not intercept pure-text paste (default browser behavior runs)", async () => {
    const user = userEvent.setup()
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.click(textarea)
    await user.paste("hello world")
    expect(textarea.value).toBe("hello world")
  })

  it("shows an error message when a pasted image is over the size cap", async () => {
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    const huge = new File([new Uint8Array(11 * 1024 * 1024)], "image.png", { type: "image/png" })
    textarea.dispatchEvent(pasteEvent(makePasteData([huge])))
    await waitFor(() => expect(screen.getByText(/over 10 MB/i)).toBeInTheDocument())
    // No thumbnail, no text.
    expect(container.querySelector(".image-thumb")).toBeNull()
    expect(textarea.value).toBe("")
  })

  it("renders multiple pasted images as separate thumbnails", async () => {
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    const a = new File([new Uint8Array(100)], "image.png", { type: "image/png" })
    const b = new File([new Uint8Array(100)], "image.png", { type: "image/jpeg" })
    textarea.dispatchEvent(pasteEvent(makePasteData([a, b])))
    await waitFor(() => expect(container.querySelectorAll(".image-thumb").length).toBe(2))
  })

  it("pasted text alongside an image goes into the textarea, image to thumbnail", async () => {
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    const file = new File([new Uint8Array(100)], "image.png", { type: "image/png" })
    textarea.dispatchEvent(pasteEvent(makePasteData([file], "from clipboard")))
    await waitFor(() => expect(container.querySelector(".image-thumb")).not.toBeNull())
    expect(textarea.value).toBe("from clipboard")
  })

  it("clicking the thumbnail opens a fullscreen lightbox preview", async () => {
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    const file = new File([new Uint8Array(100)], "image.png", { type: "image/png" })
    textarea.dispatchEvent(pasteEvent(makePasteData([file])))
    await waitFor(() => expect(container.querySelector(".image-thumb")).not.toBeNull())
    const user = userEvent.setup()
    const openBtn = screen.getByRole("button", { name: /Preview pasted-image\.png/i })
    await user.click(openBtn)
    expect(screen.getByRole("dialog", { name: /preview of pasted-image\.png/i })).toBeInTheDocument()
    expect(document.querySelector(".image-preview-img")?.getAttribute("src")).toMatch(/^data:image\/png;base64,/)
  })

  it("clicking the X remove button does NOT open the lightbox", async () => {
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    const file = new File([new Uint8Array(100)], "image.png", { type: "image/png" })
    textarea.dispatchEvent(pasteEvent(makePasteData([file])))
    await waitFor(() => expect(container.querySelector(".image-thumb")).not.toBeNull())
    const user = userEvent.setup()
    const removeBtn = screen.getByRole("button", { name: /Remove pasted-image\.png/i })
    await user.click(removeBtn)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(container.querySelector(".image-thumb")).toBeNull()
  })

  it("lightbox closes on Esc key", async () => {
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    const file = new File([new Uint8Array(100)], "image.png", { type: "image/png" })
    textarea.dispatchEvent(pasteEvent(makePasteData([file])))
    await waitFor(() => expect(container.querySelector(".image-thumb")).not.toBeNull())
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /Preview pasted-image\.png/i }))
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  })

  it("lightbox closes on backdrop click but stays open when clicking the image itself", async () => {
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    const file = new File([new Uint8Array(100)], "image.png", { type: "image/png" })
    textarea.dispatchEvent(pasteEvent(makePasteData([file])))
    await waitFor(() => expect(container.querySelector(".image-thumb")).not.toBeNull())
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /Preview pasted-image\.png/i }))
    // Click on the image itself — should NOT close.
    await user.click(document.querySelector(".image-preview-img") as HTMLImageElement)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
    // Click on the backdrop — closes.
    await user.click(document.querySelector(".image-preview-overlay") as HTMLDivElement)
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  })

  it("lightbox closes when clicking the modal Close button", async () => {
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} attachFile={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    const file = new File([new Uint8Array(100)], "image.png", { type: "image/png" })
    textarea.dispatchEvent(pasteEvent(makePasteData([file])))
    await waitFor(() => expect(container.querySelector(".image-thumb")).not.toBeNull())
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: /Preview pasted-image\.png/i }))
    await user.click(screen.getByRole("button", { name: /Close preview/i }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  })
})

describe("PromptBox / command picker", () => {
  const COMMANDS = [
    { name: "deploy", description: "Ship it", takesArguments: true },
    { name: "compact", description: "Compact the session", takesArguments: false },
    { name: "review", description: "Review changes", takesArguments: true },
    { name: "new", description: "Start a new chat", takesArguments: false, allowedWhileBusy: true },
  ]

  it("opens the command picker listing all commands when you type /", async () => {
    const user = userEvent.setup()
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} commands={COMMANDS} onRunCommand={vi.fn()} />)
    await user.type(screen.getByRole("textbox"), "/")
    const list = await screen.findByRole("listbox", { name: /Commands/i })
    expect(within(list).getByText("/deploy")).toBeInTheDocument()
    expect(within(list).getByText("/compact")).toBeInTheDocument()
    expect(within(list).getByText("/review")).toBeInTheDocument()
  })

  it("filters commands as you type", async () => {
    const user = userEvent.setup()
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} commands={COMMANDS} onRunCommand={vi.fn()} />)
    await user.type(screen.getByRole("textbox"), "/dep")
    const list = await screen.findByRole("listbox", { name: /Commands/i })
    expect(within(list).getByText("/deploy")).toBeInTheDocument()
    expect(within(list).queryByText("/compact")).toBeNull()
    expect(within(list).queryByText("/review")).toBeNull()
  })

  it("selecting an argument-taking command inserts /name and waits (does not run)", async () => {
    const user = userEvent.setup()
    const onRunCommand = vi.fn()
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} commands={COMMANDS} onRunCommand={onRunCommand} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "/deploy")
    await screen.findByRole("listbox", { name: /Commands/i })
    await user.keyboard("{Enter}")
    expect(textarea.value).toBe("/deploy ")
    expect(onRunCommand).not.toHaveBeenCalled()
    expect(screen.queryByRole("listbox", { name: /Commands/i })).toBeNull()
  })

  it("selecting an argument-less command runs it immediately and clears", async () => {
    const user = userEvent.setup()
    const onRunCommand = vi.fn()
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} commands={COMMANDS} onRunCommand={onRunCommand} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "/compact")
    await screen.findByRole("listbox", { name: /Commands/i })
    await user.keyboard("{Enter}")
    expect(onRunCommand).toHaveBeenCalledWith("compact", "")
    expect(textarea.value).toBe("")
  })

  it("typing /name args + Enter runs the command with its arguments", async () => {
    const user = userEvent.setup()
    const onRunCommand = vi.fn()
    const onSend = vi.fn()
    render(<PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} commands={COMMANDS} onRunCommand={onRunCommand} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "/deploy prod")
    await user.keyboard("{Enter}")
    expect(onRunCommand).toHaveBeenCalledWith("deploy", "prod")
    expect(onSend).not.toHaveBeenCalled()
    expect(textarea.value).toBe("")
  })

  it("an unknown /command sends as a normal prompt (backward compatible)", async () => {
    const user = userEvent.setup()
    const onRunCommand = vi.fn()
    const onSend = vi.fn()
    render(<PromptBox busy={false} onSend={onSend} onAbort={vi.fn()} commands={COMMANDS} onRunCommand={onRunCommand} />)
    await user.type(screen.getByRole("textbox"), "/nope thing")
    await user.keyboard("{Enter}")
    expect(onRunCommand).not.toHaveBeenCalled()
    expect(onSend).toHaveBeenCalledWith("/nope thing", undefined, undefined, undefined)
  })

  it("does not open the picker when there are no commands", async () => {
    const user = userEvent.setup()
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} commands={[]} onRunCommand={vi.fn()} />)
    await user.type(screen.getByRole("textbox"), "/")
    expect(screen.queryByRole("listbox", { name: /Commands/i })).toBeNull()
  })

  it("does not run a command on Enter during IME composition", async () => {
    const user = userEvent.setup()
    const onRunCommand = vi.fn()
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} commands={COMMANDS} onRunCommand={onRunCommand} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "/compact")
    await screen.findByRole("listbox", { name: /Commands/i })
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    Object.defineProperty(event, "isComposing", { value: true, configurable: true })
    textarea.dispatchEvent(event)
    expect(onRunCommand).not.toHaveBeenCalled()
  })

  it("does not run a turn-bound command while busy and shows a hint instead", async () => {
    const user = userEvent.setup()
    const onRunCommand = vi.fn()
    render(<PromptBox busy={true} onSend={vi.fn()} onAbort={vi.fn()} commands={COMMANDS} onRunCommand={onRunCommand} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "/compact")
    await screen.findByRole("listbox", { name: /Commands/i })
    await user.keyboard("{Enter}")
    expect(onRunCommand).not.toHaveBeenCalled()
    expect(screen.getByText(/\/compact can't run while a turn is in progress/)).toBeInTheDocument()
    // The typed command stays put — nothing ran, nothing was queued.
    expect(textarea.value).toBe("/compact")
  })

  it("runs an allowedWhileBusy command while busy", async () => {
    const user = userEvent.setup()
    const onRunCommand = vi.fn()
    render(<PromptBox busy={true} onSend={vi.fn()} onAbort={vi.fn()} commands={COMMANDS} onRunCommand={onRunCommand} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "/new")
    await screen.findByRole("listbox", { name: /Commands/i })
    await user.keyboard("{Enter}")
    expect(onRunCommand).toHaveBeenCalledWith("new", "")
    expect(textarea.value).toBe("")
    expect(screen.queryByText(/can't run while a turn is in progress/)).toBeNull()
  })

  it("clears the busy hint when the turn ends", async () => {
    const user = userEvent.setup()
    const onRunCommand = vi.fn()
    const { rerender } = render(
      <PromptBox busy={true} onSend={vi.fn()} onAbort={vi.fn()} commands={COMMANDS} onRunCommand={onRunCommand} />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "/compact")
    await screen.findByRole("listbox", { name: /Commands/i })
    await user.keyboard("{Enter}")
    expect(screen.getByText(/can't run while a turn is in progress/)).toBeInTheDocument()
    rerender(
      <PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} commands={COMMANDS} onRunCommand={onRunCommand} />,
    )
    expect(screen.queryByText(/can't run while a turn is in progress/)).toBeNull()
  })

  it("clears the busy hint when the user edits the text", async () => {
    const user = userEvent.setup()
    const onRunCommand = vi.fn()
    render(<PromptBox busy={true} onSend={vi.fn()} onAbort={vi.fn()} commands={COMMANDS} onRunCommand={onRunCommand} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "/compact")
    await screen.findByRole("listbox", { name: /Commands/i })
    await user.keyboard("{Enter}")
    expect(screen.getByText(/can't run while a turn is in progress/)).toBeInTheDocument()
    await user.type(textarea, "x")
    expect(screen.queryByText(/can't run while a turn is in progress/)).toBeNull()
  })
})

describe("PromptBox / queueing while busy", () => {
  it("Enter while busy queues the message and clears the composer when onQueue is wired", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    const onQueue = vi.fn()
    render(<PromptBox busy={true} onSend={onSend} onQueue={onQueue} onAbort={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "follow-up prompt")
    await user.keyboard("{Enter}")
    expect(onSend).not.toHaveBeenCalled()
    expect(onQueue).toHaveBeenCalledWith("follow-up prompt", undefined, undefined, undefined)
    expect(textarea.value).toBe("")
  })

  it("Enter while aborting queues too — a follow-up typed after Stop is deliberate", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    const onQueue = vi.fn()
    render(<PromptBox busy={false} aborting={true} onSend={onSend} onQueue={onQueue} onAbort={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "after the stop")
    await user.keyboard("{Enter}")
    expect(onSend).not.toHaveBeenCalled()
    expect(onQueue).toHaveBeenCalledWith("after the stop", undefined, undefined, undefined)
    expect(textarea.value).toBe("")
  })

  it("Enter while busy WITHOUT onQueue keeps the old block: nothing fires, text retained", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    render(<PromptBox busy={true} onSend={onSend} onAbort={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "not queued")
    await user.keyboard("{Enter}")
    expect(onSend).not.toHaveBeenCalled()
    expect(textarea.value).toBe("not queued")
  })

  it("the edit composer never queues, even with onQueue passed", async () => {
    const user = userEvent.setup()
    const onSend = vi.fn()
    const onQueue = vi.fn()
    render(
      <PromptBox
        busy={true}
        variant="edit"
        initial={{ text: "edited text" }}
        onSend={onSend}
        onQueue={onQueue}
        onAbort={vi.fn()}
      />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    textarea.focus()
    await user.keyboard("{Enter}")
    expect(onSend).not.toHaveBeenCalled()
    expect(onQueue).not.toHaveBeenCalled()
    expect(textarea.value).toBe("edited text")
  })

  it("a typed known command while busy neither runs nor queues (would send '/compact' as prose)", async () => {
    const user = userEvent.setup()
    const onRunCommand = vi.fn()
    const onQueue = vi.fn()
    const commands = [{ name: "compact", description: "Compact the session", takesArguments: false }]
    render(
      <PromptBox
        busy={true}
        onSend={vi.fn()}
        onQueue={onQueue}
        onAbort={vi.fn()}
        commands={commands}
        onRunCommand={onRunCommand}
      />,
    )
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    await user.type(textarea, "/compact")
    await screen.findByRole("listbox", { name: /Commands/i })
    // Close the picker so Enter reaches submit() instead of the picker.
    await user.keyboard("{Escape}")
    await user.keyboard("{Enter}")
    expect(onRunCommand).not.toHaveBeenCalled()
    expect(onQueue).not.toHaveBeenCalled()
    expect(textarea.value).toBe("/compact")
  })

  it("swaps the placeholder to the queue hint while busy with onQueue wired", () => {
    const { rerender } = render(<PromptBox busy={true} onSend={vi.fn()} onQueue={vi.fn()} onAbort={vi.fn()} />)
    expect(screen.getByPlaceholderText(/Enter to queue/i)).toBeInTheDocument()
    rerender(<PromptBox busy={false} onSend={vi.fn()} onQueue={vi.fn()} onAbort={vi.fn()} />)
    expect(screen.getByPlaceholderText(/Enter to send/i)).toBeInTheDocument()
  })

  it("keeps the attach button enabled while busy when queueing is available", () => {
    const { rerender } = render(
      <PromptBox busy={true} onSend={vi.fn()} onQueue={vi.fn()} onAbort={vi.fn()} attachFile={async () => ({ attachments: [] })} />,
    )
    const attach = () => screen.getByRole("button", { name: /Attach image/i }) as HTMLButtonElement
    expect(attach().disabled).toBe(false)
    rerender(
      <PromptBox busy={true} onSend={vi.fn()} onAbort={vi.fn()} attachFile={async () => ({ attachments: [] })} />,
    )
    expect(attach().disabled).toBe(true)
  })
})

describe("PromptBox Stop ring clock (#621)", () => {
  it("puts the Stop button on the shared breathing clock while busy", () => {
    const { container, rerender } = render(<PromptBox busy={true} onSend={vi.fn()} onAbort={vi.fn()} />)
    const stop = container.querySelector('button[aria-label="Stop"]') as HTMLElement
    expect(stop.style.animationDelay).toMatch(/^-?\d+ms$/)
    // Stopping… is disabled and does not animate, so it carries no phase.
    rerender(<PromptBox busy={true} aborting={true} onSend={vi.fn()} onAbort={vi.fn()} />)
    const stopping = container.querySelector('button[aria-label="Stopping…"]') as HTMLElement
    expect(stopping.style.animationDelay).toBe("")
  })
})

describe("PromptBox / picker entrance (#670)", () => {
  const isEntering = (el: HTMLElement) => el.classList.contains("popover-enter")

  it("animates the picker that opened, not the ones it swaps to while open", async () => {
    const user = userEvent.setup()
    const searchFiles = vi.fn().mockResolvedValue([{ path: "src/foo.ts", name: "foo.ts" }])
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} searchFiles={searchFiles} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement

    await user.type(textarea, "@")
    expect(isEntering(await screen.findByRole("listbox", { name: "Categories" }))).toBe(true)
    // With hits already loaded for the empty query, the first typed character
    // swaps the category menu for the file list in the same frame. Typing
    // before they arrive closes the picker until results land, and that
    // reopening animates like any other.
    await waitFor(() => expect(searchFiles).toHaveBeenCalledWith(""))

    await user.type(textarea, "f")
    expect(isEntering(await screen.findByRole("listbox", { name: "Files" }))).toBe(false)

    await user.keyboard("{Backspace}")
    expect(isEntering(await screen.findByRole("listbox", { name: "Categories" }))).toBe(false)

    await user.clear(textarea)
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull())
    await user.type(textarea, "@")
    expect(isEntering(await screen.findByRole("listbox", { name: "Categories" }))).toBe(true)
  })

  it("animates the command picker when / opens it and keeps the class while filtering", async () => {
    const user = userEvent.setup()
    const commands = [
      { name: "deploy", description: "Ship it", takesArguments: true },
      { name: "compact", description: "Compact the session", takesArguments: false },
    ]
    render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} commands={commands} onRunCommand={vi.fn()} />)
    await user.type(screen.getByRole("textbox"), "/")
    expect(isEntering(await screen.findByRole("listbox", { name: "Commands" }))).toBe(true)
    await user.type(screen.getByRole("textbox"), "dep")
    expect(isEntering(screen.getByRole("listbox", { name: "Commands" }))).toBe(true)
  })
})
