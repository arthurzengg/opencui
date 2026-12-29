import { describe, it, expect, vi, afterEach } from "vitest"
import { act, render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MessageView } from "../../webview/src/components/MessageView"
import type { Message } from "../../webview/src/hooks/useChatState"
import { TurnStartContext } from "../../webview/src/trace-context"
import { vscode } from "../../webview/src/vscode"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function userMessage(text: string, opts: { id?: string; backendID?: string } = {}): Message {
  return {
    id: opts.id ?? "u1",
    role: "user",
    blocks: [{ type: "text", text }],
    backendID: opts.backendID,
  } as Message
}

function assistantMessage(text: string, opts: { id?: string; pending?: boolean } = {}): Message {
  return {
    id: opts.id ?? "a1",
    role: "assistant",
    blocks: text ? [{ type: "text", text }] : [],
    pending: opts.pending,
  } as Message
}

function rect(height: number): DOMRect {
  return {
    x: 0,
    y: 0,
    width: 100,
    height,
    top: 0,
    left: 0,
    right: 100,
    bottom: height,
    toJSON: () => ({}),
  } as DOMRect
}

describe("MessageView (user role)", () => {
  it("renders the user message text", () => {
    render(
      <MessageView
        message={userMessage("hello world")}
        processOpen={false}
        processOnly={false}
      />,
    )
    expect(screen.getByText("hello world")).toBeInTheDocument()
  })

  it("renders edit hint icon when an onEditMessage handler is provided", () => {
    const { container } = render(
      <MessageView
        message={userMessage("hi", { backendID: "b1" })}
        processOpen={false}
        processOnly={false}
        onEditMessage={vi.fn()}
      />,
    )
    expect(container.querySelector(".user-edit-hint")).not.toBeNull()
  })

  it("opens edit mode when bubble is clicked (editable state)", async () => {
    const user = userEvent.setup()
    const { container } = render(
      <MessageView
        message={userMessage("hi", { backendID: "b1" })}
        processOpen={false}
        processOnly={false}
        onEditMessage={vi.fn()}
      />,
    )
    const bubble = container.querySelector(".msg.role-user") as HTMLElement
    await user.click(bubble)
    // Now in edit mode — textarea should appear
    expect(container.querySelector("textarea")).not.toBeNull()
    expect(screen.getByRole("button", { name: "Save & regenerate" })).toBeInTheDocument()
  })

  it("renders a pasted URL as a real link, excluding trailing punctuation", () => {
    const { container } = render(
      <MessageView
        message={userMessage("check https://example.com/docs, thanks")}
        processOpen={false}
        processOnly={false}
      />,
    )
    const link = container.querySelector(".user-text a.user-link") as HTMLAnchorElement
    expect(link).not.toBeNull()
    expect(link.getAttribute("href")).toBe("https://example.com/docs")
    expect(link.textContent).toBe("https://example.com/docs")
    // Same anchor shape as Markdown.tsx: the webview swallows same-tab
    // navigations, so _blank is what makes the click actually open.
    expect(link.getAttribute("target")).toBe("_blank")
    expect(link.getAttribute("rel")).toBe("noreferrer noopener")
  })

  it("clicking a link does not flip the bubble into edit mode", async () => {
    const user = userEvent.setup()
    const { container } = render(
      <MessageView
        message={userMessage("see https://example.com", { backendID: "b1" })}
        processOpen={false}
        processOnly={false}
        onEditMessage={vi.fn()}
      />,
    )
    const link = container.querySelector("a.user-link") as HTMLAnchorElement
    // jsdom can't navigate; block the default action but let propagation run
    // so the click still reaches the bubble's click-to-edit handler if the
    // anchor fails to stopPropagation.
    link.addEventListener("click", (e) => e.preventDefault())
    await user.click(link)
    expect(container.querySelector("textarea")).toBeNull()

    // The bubble itself still enters edit mode when clicked outside the link.
    await user.click(container.querySelector(".msg.role-user") as HTMLElement)
    expect(container.querySelector("textarea")).not.toBeNull()
  })

  it("passes onOpenLink through to the edit composer for Cmd+Click", async () => {
    const user = userEvent.setup()
    const onOpenLink = vi.fn()
    const { container } = render(
      <MessageView
        message={userMessage("see https://example.com ok", { backendID: "b1" })}
        processOpen={false}
        processOnly={false}
        onEditMessage={vi.fn()}
        onOpenLink={onOpenLink}
      />,
    )
    await user.click(container.querySelector(".msg.role-user") as HTMLElement)
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement
    expect(textarea.value).toBe("see https://example.com ok")
    textarea.setSelectionRange(10, 10)
    fireEvent.click(textarea, { metaKey: true })
    expect(onOpenLink).toHaveBeenCalledWith("https://example.com")
  })

  it("restores past-chat mention chips when editing a sent message", async () => {
    const user = userEvent.setup()
    const message = userMessage("@chat:Old_chat revisit", { backendID: "b1" })
    message.conversationMentions = [{ label: "chat:Old_chat", id: "old" }]
    const { container } = render(
      <MessageView
        message={message}
        processOpen={false}
        processOnly={false}
        onEditMessage={vi.fn()}
        conversations={[{ id: "old", title: "Renamed chat", updatedAt: Date.now() - 60_000 }]}
        activeConversationID="current"
      />,
    )
    const bubble = container.querySelector(".msg.role-user") as HTMLElement
    await user.click(bubble)
    await waitFor(() => expect(container.querySelector(".mention-chip")).not.toBeNull())
    expect(container.querySelector(".promptbox .mention-chip")?.textContent).toBe("@Old\u00A0chat")
  })

  it("freezes the message footprint while the edit overlay expands", async () => {
    const user = userEvent.setup()
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
      const element = this as HTMLElement
      if (element.classList.contains("msg")) {
        return rect(32)
      }
      return rect(0)
    })

    try {
      const { container } = render(
        <MessageView
          message={userMessage("hi", { backendID: "b1" })}
          processOpen={false}
          processOnly={false}
          onEditMessage={vi.fn()}
        />,
      )
      const bubble = container.querySelector(".msg.role-user") as HTMLElement
      await user.click(bubble)
      expect(bubble.style.getPropertyValue("--edit-placeholder-height")).toBe("32px")
      expect(container.querySelector(".user-edit-layer")).not.toBeNull()
      expect(bubble.getAttribute("data-edit-phase")).toBe("editing")
    } finally {
      rectSpy.mockRestore()
    }
  })

  it("does NOT enter edit mode while busy", async () => {
    const user = userEvent.setup()
    const { container } = render(
      <MessageView
        message={userMessage("hi", { backendID: "b1" })}
        processOpen={false}
        processOnly={false}
        busy={true}
        onEditMessage={vi.fn()}
      />,
    )
    const bubble = container.querySelector(".msg.role-user") as HTMLElement
    await user.click(bubble)
    expect(container.querySelector("textarea")).toBeNull()
  })

  it("does NOT enter edit mode without backendID", async () => {
    const user = userEvent.setup()
    const { container } = render(
      <MessageView
        message={userMessage("hi")} // no backendID
        processOpen={false}
        processOnly={false}
        onEditMessage={vi.fn()}
      />,
    )
    const bubble = container.querySelector(".msg.role-user") as HTMLElement
    await user.click(bubble)
    expect(container.querySelector("textarea")).toBeNull()
  })

  it("calls onEditMessage when Save & regenerate is clicked with a changed value", async () => {
    const user = userEvent.setup()
    const onEditMessage = vi.fn()
    const { container } = render(
      <MessageView
        message={userMessage("original", { id: "u-edit", backendID: "b1" })}
        processOpen={false}
        processOnly={false}
        onEditMessage={onEditMessage}
      />,
    )
    await user.click(container.querySelector(".msg.role-user") as HTMLElement)
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement
    await user.clear(textarea)
    await user.type(textarea, "updated text")
    await user.click(screen.getByRole("button", { name: "Save & regenerate" }))
    expect(onEditMessage).toHaveBeenCalledWith("u-edit", "updated text", undefined, undefined, undefined)
  })

  it("clicking Save with unchanged content does NOT fire onEditMessage", async () => {
    const user = userEvent.setup()
    const onEditMessage = vi.fn()
    const { container } = render(
      <MessageView
        message={userMessage("same text", { backendID: "b1" })}
        processOpen={false}
        processOnly={false}
        onEditMessage={onEditMessage}
      />,
    )
    await user.click(container.querySelector(".msg.role-user") as HTMLElement)
    await user.click(screen.getByRole("button", { name: "Save & regenerate" }))
    // No regenerate triggered, edit mode closed.
    expect(onEditMessage).not.toHaveBeenCalled()
    expect(container.querySelector("textarea")).toBeNull()
    expect(container.querySelector(".msg.role-user")?.getAttribute("data-edit-phase")).toBe("view")
  })

  it("clicking outside returns to view mode without firing onEditMessage", async () => {
    const user = userEvent.setup()
    const onEditMessage = vi.fn()
    const { container } = render(
      <MessageView
        message={userMessage("hi", { backendID: "b1" })}
        processOpen={false}
        processOnly={false}
        onEditMessage={onEditMessage}
      />,
    )
    await user.click(container.querySelector(".msg.role-user") as HTMLElement)
    expect(container.querySelector("textarea")).not.toBeNull()
    await user.click(document.body)
    await waitFor(() => expect(container.querySelector("textarea")).toBeNull())
    expect(onEditMessage).not.toHaveBeenCalled()
  })

  it("Escape key in textarea cancels edit mode", async () => {
    const user = userEvent.setup()
    const { container } = render(
      <MessageView
        message={userMessage("hi", { backendID: "b1" })}
        processOpen={false}
        processOnly={false}
        onEditMessage={vi.fn()}
      />,
    )
    await user.click(container.querySelector(".msg.role-user") as HTMLElement)
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement
    textarea.focus()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(container.querySelector("textarea")).toBeNull())
  })

  it("Cmd+Enter in textarea fires Save with the new content", async () => {
    const user = userEvent.setup()
    const onEditMessage = vi.fn()
    const { container } = render(
      <MessageView
        message={userMessage("orig", { id: "u-cmd", backendID: "b1" })}
        processOpen={false}
        processOnly={false}
        onEditMessage={onEditMessage}
      />,
    )
    await user.click(container.querySelector(".msg.role-user") as HTMLElement)
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement
    await user.clear(textarea)
    await user.type(textarea, "via shortcut")
    await user.keyboard("{Meta>}{Enter}{/Meta}")
    expect(onEditMessage).toHaveBeenCalledWith("u-cmd", "via shortcut", undefined, undefined, undefined)
  })

  it("renders the editor-context label when message has ref", () => {
    render(
      <MessageView
        message={{ ...userMessage("hi"), ref: { label: "src/foo.ts" } } as Message}
        processOpen={false}
        processOnly={false}
      />,
    )
    expect(screen.getByText("src/foo.ts")).toBeInTheDocument()
  })
})

describe("MessageView (assistant role)", () => {
  // A pending reply with nothing to show is the Process head alone, titled
  // Thinking, with nothing to open (#798).
  it("a pending reply with no blocks is the bare Thinking line", () => {
    const { container } = render(
      <MessageView message={assistantMessage("", { pending: true })} processOpen processOnly />,
    )
    const line = container.querySelector(".process.is-bare")!
    expect(line.querySelector(".process-title")?.textContent).toBe("Thinking")
    expect(screen.getByRole("status", { name: "Thinking" })).toBe(line)
    expect(line.classList.contains("is-open")).toBe(false)
    expect(line.querySelector(".process-caret")).toBeNull()
    expect(line.querySelector<HTMLButtonElement>(".process-head")!.disabled).toBe(true)
  })

  // The light is for a pending reply only, and each drawn title joins the
  // shared clock so it does not start again at a handover (#798).
  it("only a pending reply's line is live, phased on the shared clock", () => {
    const tool = { type: "tool", update: { callID: "c1", tool: "read", status: "completed", input: { filePath: "src/foo.ts" } } }
    const step = (pending: boolean) => ({ id: "a1", role: "assistant", pending, blocks: [tool] }) as Message
    const { container, rerender } = render(<MessageView message={step(true)} processOpen processOnly />)
    const line = container.querySelector(".process")!
    expect(line.classList.contains("is-live")).toBe(true)
    expect(line.querySelector<HTMLElement>(".process-title-text")!.style.getPropertyValue("--sweep-phase")).toMatch(/^-?\d+ms$/)

    rerender(<MessageView message={step(false)} processOpen={false} processOnly={false} />)
    expect(line.classList.contains("is-live")).toBe(false)
    expect(line.querySelector<HTMLElement>(".process-title-text")!.style.getPropertyValue("--sweep-phase")).toBe("")
  })

  // Live reasoning shows through a three-line window instead of growing the
  // box; what the window holds, and when it gives way to the full text (#798).
  describe("the reasoning window", () => {
    // A first-person line, so it stays a paragraph and is not read as a title.
    const reasoning = { type: "reasoning", text: "I need to look at the abort path before changing it." }
    const tool = { type: "tool", update: { callID: "c1", tool: "read", status: "completed", input: { filePath: "src/foo.ts" } } }
    const reply = (blocks: unknown[], pending = true) => ({ id: "a1", role: "assistant", pending, blocks }) as Message

    it("holds the reasoning being written, and closes when the next block arrives", () => {
      const { container, rerender } = render(<MessageView message={reply([reasoning])} processOpen processOnly />)
      const win = container.querySelector(".process-window")!
      expect(win.classList.contains("is-closed")).toBe(false)
      expect(win.querySelector(".process-text")?.textContent).toContain("abort path")

      rerender(<MessageView message={reply([reasoning, tool])} processOpen processOnly />)
      expect(container.querySelector(".process-window")).toBe(win)
      expect(win.classList.contains("is-closed")).toBe(true)
    })

    it("gives way to all of the reasoning on a click, for the rest of the reply", () => {
      const { container, rerender } = render(<MessageView message={reply([reasoning])} processOpen processOnly />)
      fireEvent.click(screen.getByRole("button", { name: "Show all of the reasoning" }))
      expect(container.querySelector(".process-window")).toBeNull()
      expect(container.querySelector(".process-text")?.textContent).toContain("abort path")

      rerender(<MessageView message={reply([reasoning, tool])} processOpen processOnly />)
      expect(container.querySelector(".process-window")).toBeNull()
      expect(container.querySelector(".process-text")?.textContent).toContain("abort path")
    })

    it("never holds a finished reply's reasoning: not when restored, not once its box is opened by hand", () => {
      const restored = render(<MessageView message={reply([reasoning, tool], false)} processOpen={false} processOnly={false} />)
      fireEvent.click(restored.container.querySelector(".process-head")!)
      expect(restored.container.querySelector(".process-window")).toBeNull()
      expect(restored.container.querySelector(".process-text")?.textContent).toContain("abort path")
      restored.unmount()

      // A box that lived through the turn keeps the window shut while it
      // folds, so the fold does not start by growing; opening it shows all.
      const { container, rerender } = render(<MessageView message={reply([reasoning, tool])} processOpen processOnly />)
      rerender(<MessageView message={reply([reasoning, tool], false)} processOpen={false} processOnly={false} />)
      expect(container.querySelector(".process-window.is-closed")).not.toBeNull()
      fireEvent.click(container.querySelector(".process-head")!)
      expect(container.querySelector(".process-window")).toBeNull()
      expect(container.querySelector(".process-text")?.textContent).toContain("abort path")
    })
  })

  // The live line says how long the turn has run: not in its first seconds,
  // where it would only flicker, and never on a line that is no longer live (#798).
  it("the live line counts the turn's time once three seconds have passed", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-11-23T10:00:00Z"))
    const since = Date.now()
    const tool = { type: "tool", update: { callID: "c1", tool: "read", status: "completed", input: { filePath: "src/foo.ts" } } }
    const view = (pending: boolean) => (
      <TurnStartContext.Provider value={since}>
        <MessageView message={{ id: "a1", role: "assistant", pending, blocks: [tool] } as Message} processOpen processOnly />
      </TurnStartContext.Provider>
    )
    const { container, rerender } = render(view(true))
    act(() => {
      vi.advanceTimersByTime(2900)
    })
    expect(container.querySelector(".process-elapsed")).toBeNull()
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(container.querySelector(".process-elapsed")?.textContent).toBe("3s")
    act(() => {
      vi.advanceTimersByTime(5000)
    })
    expect(container.querySelector(".process-elapsed")?.textContent).toBe("8s")

    rerender(view(false))
    expect(container.querySelector(".process-elapsed")).toBeNull()
  })

  // The first block opens the line that was already there: the same node,
  // and its words change in place. The old words are drawn from an attribute
  // while they leave, so the title never reads as two (#798).
  it("the first block opens the Thinking line and changes its words in place", () => {
    vi.useFakeTimers()
    const tool = { type: "tool", update: { callID: "c1", tool: "read", status: "running", input: { filePath: "src/foo.ts" } } }
    const reply = (blocks: unknown[]) => ({ id: "a1", role: "assistant", pending: true, blocks }) as Message
    const { container, rerender } = render(<MessageView message={reply([])} processOpen processOnly />)
    const line = container.querySelector(".process")!
    const head = line.querySelector(".process-head")!

    rerender(<MessageView message={reply([tool])} processOpen processOnly />)
    expect(container.querySelector(".process")).toBe(line)
    expect(line.querySelector(".process-head")).toBe(head)
    expect(line.classList.contains("is-bare")).toBe(false)
    expect(line.classList.contains("is-open")).toBe(true)
    expect(line.querySelector(".process-caret")).not.toBeNull()
    const title = line.querySelector(".process-title")!
    expect(title.textContent).not.toContain("Thinking")
    expect(title.querySelector(".process-title-out")?.getAttribute("data-text")).toBe("Thinking")
    expect(title.querySelector(".process-title-text")!.classList.contains("is-entering")).toBe(true)

    act(() => {
      vi.advanceTimersByTime(250)
    })
    expect(title.querySelector(".process-title-out")).toBeNull()
  })

  /** Each table's rows as [label, value] pairs, in order. */
  function usageRows(popover: HTMLElement): string[][][] {
    return Array.from(popover.querySelectorAll(".msg-usage-table")).map((table) => {
      const labels = Array.from(table.querySelectorAll(".msg-usage-label"), (el) => el.textContent ?? "")
      const values = Array.from(table.querySelectorAll(".msg-usage-value"), (el) => el.textContent ?? "")
      return labels.map((label, i) => [label, values[i]])
    })
  }

  it("shows only the cost at rest and lays the breakdown out as labelled rows (#742)", () => {
    const msg = {
      ...assistantMessage("response"),
      usage: { model: "claude-opus-4-7", cost: 0.0025, tokens: { input: 100, output: 50, reasoning: 0 } },
    } as Message
    const { container } = render(<MessageView message={msg} processOpen={false} processOnly={false} />)
    const chip = container.querySelector(".msg-usage") as HTMLElement
    expect(chip.firstChild?.textContent).toBe("$0.0025")
    const popover = chip.querySelector(".msg-usage-popover") as HTMLElement
    expect(popover.getAttribute("aria-hidden")).toBe("true")
    expect(popover.querySelector(".msg-usage-model")?.textContent).toBe("claude-opus-4-7")
    expect(usageRows(popover)).toEqual([
      [["Cost", "$0.0025"], ["Tokens", "150"]],
      [["Input", "100"], ["Output", "50"]],
    ])
    expect(chip.getAttribute("aria-label")).toBe("claude-opus-4-7, Cost $0.0025, Tokens 150, Input 100, Output 50")
    expect(chip.tabIndex).toBe(0)
  })

  it("opens the breakdown downward when the scroller has no room above the chip (#742)", () => {
    const msg = {
      ...assistantMessage("response"),
      usage: { model: "m", cost: 0.0025, tokens: { input: 100, output: 50, reasoning: 0 } },
    } as Message
    const { container } = render(
      <div className="messages">
        <MessageView message={msg} processOpen={false} processOnly={false} />
      </div>,
    )
    const chip = container.querySelector(".msg-usage") as HTMLElement
    const popover = chip.querySelector(".msg-usage-popover") as HTMLElement
    Object.defineProperty(popover, "offsetHeight", { value: 150 })
    const at = (top: number) => () => ({ top, bottom: top + 16, left: 0, right: 0, width: 0, height: 16, x: 0, y: top, toJSON() {} }) as DOMRect
    chip.getBoundingClientRect = at(40)
    fireEvent.mouseEnter(chip)
    expect(popover.classList.contains("is-below")).toBe(true)
    chip.getBoundingClientRect = at(400)
    fireEvent.mouseLeave(chip)
    fireEvent.mouseEnter(chip)
    expect(popover.classList.contains("is-below")).toBe(false)
  })

  it("shows the token total at rest when the model reports no cost", () => {
    const msg = {
      ...assistantMessage("response"),
      usage: { model: "local/llama", cost: 0, tokens: { input: 9000, output: 930, reasoning: 0 } },
    } as Message
    const { container } = render(<MessageView message={msg} processOpen={false} processOnly={false} />)
    expect(container.querySelector(".msg-usage")?.firstChild?.textContent).toBe("9,930 tokens")
  })

  it("hides the usage chip while the chat is busy", () => {
    const msg = {
      ...assistantMessage("response"),
      usage: { model: "claude-opus-4-7", cost: 0.0025, tokens: { input: 100, output: 50, reasoning: 0 } },
    } as Message
    const { container } = render(<MessageView message={msg} processOpen={false} processOnly={false} busy />)
    expect(container.querySelector(".msg-usage")).toBeNull()
  })

  it("keeps the process panel body mounted (clipped) when collapsed", () => {
    // The grid-clip refactor animates expand/collapse by clipping an
    // always-mounted body rather than mounting/unmounting it. Guard that the
    // body stays in the DOM when collapsed, and the container lacks is-open.
    const msg = {
      id: "a-proc",
      role: "assistant",
      blocks: [
        { type: "tool", update: { callID: "c1", tool: "read", status: "completed", input: { filePath: "src/foo.ts" } } },
      ],
    } as Message
    const { container } = render(
      <MessageView message={msg} processOpen={false} processOnly={true} />,
    )
    expect(container.querySelector(".process-body")).not.toBeNull()
    expect(container.querySelector(".process")?.classList.contains("is-open")).toBe(false)
  })

  it("keeps a live panel the user folded closed when the next block lands", () => {
    const tool = (callID: string) => ({
      type: "tool",
      update: { callID, tool: "read", status: "completed", input: { filePath: "src/foo.ts" } },
    })
    const live = (blocks: unknown[]) => ({ id: "a-live", role: "assistant", pending: true, blocks } as Message)
    const { container, rerender } = render(<MessageView message={live([tool("c1")])} processOpen processOnly={false} />)
    const panel = container.querySelector(".process")!
    expect(panel.classList.contains("is-open")).toBe(true)
    fireEvent.click(panel.querySelector<HTMLButtonElement>(".process-head")!)
    expect(panel.classList.contains("is-open")).toBe(false)
    rerender(<MessageView message={live([tool("c1"), tool("c2")])} processOpen processOnly={false} />)
    expect(panel.classList.contains("is-open")).toBe(false)
  })

  it("shows a short trailing text after a tool as the answer, not buried in the work panel", () => {
    const msg = {
      id: "a-trail",
      role: "assistant",
      blocks: [
        { type: "tool", update: { callID: "c1", tool: "edit", status: "completed", input: { filePath: "src/foo.ts", oldString: "a", newString: "b" } } },
        { type: "text", text: "Done." },
      ],
    } as Message
    const { container } = render(<MessageView message={msg} processOpen={false} processOnly={false} />)
    const panel = container.querySelector(".process")
    expect(panel).not.toBeNull() // the tool shows as a work panel...
    const answer = screen.getByText("Done.")
    expect(panel?.contains(answer)).toBe(false) // ...and the answer renders outside it
  })

  it("renders no separate answer when the message ends on a tool", () => {
    const msg = {
      id: "a-toolend",
      role: "assistant",
      blocks: [
        { type: "text", text: "Let me check the file." },
        { type: "tool", update: { callID: "c1", tool: "read", status: "completed", input: { filePath: "src/foo.ts" } } },
      ],
    } as Message
    const { container } = render(<MessageView message={msg} processOpen={false} processOnly={false} />)
    const panel = container.querySelector(".process")
    expect(panel).not.toBeNull()
    // The narration is folded into the panel (lazy body — expand to see it),
    // not promoted to an answer.
    fireEvent.click(panel!.querySelector<HTMLButtonElement>(".process-head")!)
    expect(panel?.textContent).toContain("Let me check the file")
    // No answer markdown is rendered as a sibling outside the panel.
    expect(container.querySelector(".msg.role-assistant > .md")).toBeNull()
  })

  it("folds reasoning before the trailing answer while showing the answer", () => {
    const msg = {
      id: "a-reason-then-text",
      role: "assistant",
      blocks: [
        { type: "reasoning", text: "Thinking about the null case." },
        { type: "text", text: "The fix is a guard clause." },
      ],
    } as Message
    const { container } = render(<MessageView message={msg} processOpen={false} processOnly={false} />)
    const panel = container.querySelector(".process")
    expect(panel).not.toBeNull()
    expect(panel?.textContent).toContain("Thinking about the null case") // reasoning folded
    const answer = screen.getByText("The fix is a guard clause.")
    expect(panel?.contains(answer)).toBe(false) // answer outside the panel
  })

  it("shows a reasoning title once: in the head when it is the headline, in the body otherwise", () => {
    const approach = {
      type: "reasoning",
      text: "## Approach\n\n- decode the input\n- dispatch to `handler`\n- emit a result",
    }
    const titled = render(
      <MessageView message={{ id: "a-reason-titled", role: "assistant", blocks: [approach] } as Message} processOpen processOnly={false} />,
    )
    expect(titled.container.querySelector(".process-title")?.textContent).toBe("Approach")
    expect(titled.container.querySelector(".process-text-title")).toBeNull()
    expect(titled.container.querySelectorAll(".process-text li").length).toBe(3)
    expect(titled.container.querySelector(".process-text code")?.textContent).toBe("handler")
    titled.unmount()

    const read = { type: "tool", update: { callID: "c1", tool: "read", status: "completed", input: { filePath: "src/foo.ts" } } }
    const summarized = render(
      <MessageView message={{ id: "a-reason-tools", role: "assistant", blocks: [approach, read] } as Message} processOpen processOnly={false} />,
    )
    expect(summarized.container.querySelector(".process-title")?.textContent).toBe("Read 1")
    expect(summarized.container.querySelector(".process-text-title")?.textContent).toBe("Approach")
  })

  it("renders markdown headings in reasoning body when no title is extracted", () => {
    const msg = {
      id: "a-reason-notitle",
      role: "assistant",
      blocks: [
        {
          type: "reasoning",
          // Long first line defeats textTitle's <8-word guard, so the whole
          // block flows through Markdown without title extraction.
          text: "This reasoning has a very long first sentence that should never be promoted to a panel title field.\n\n## Sub-Heading\n\n- one\n- two",
        },
      ],
    } as Message
    const { container } = render(
      <MessageView message={msg} processOpen={true} processOnly={false} />,
    )
    expect(container.querySelector(".process-text h2")?.textContent).toBe("Sub-Heading")
    expect(container.querySelectorAll(".process-text li").length).toBe(2)
  })
})

describe("MessageView edit preserves mentions + attachments", () => {
  function userWithMentions(text: string, mentions: string[], opts: { id?: string; backendID?: string } = {}): Message {
    return {
      id: opts.id ?? "u-mention",
      role: "user",
      blocks: [{ type: "text", text }],
      backendID: opts.backendID ?? "b1",
      mentions,
    } as Message
  }

  function userWithAttachment(
    text: string,
    attachment: { mime: string; filename: string; dataUrl: string; bytes: number },
    opts: { id?: string } = {},
  ): Message {
    return {
      id: opts.id ?? "u-att",
      role: "user",
      blocks: [
        { type: "attachment", ...attachment },
        { type: "text", text },
      ],
      backendID: "b1",
    } as Message
  }

  // The transcript is paint-contained (#870), which makes it the box a fixed
  // overlay rendered inside it is placed against: the preview opened far
  // above the view. It is drawn on the body instead.
  it("opens a sent image's preview on the body, outside the transcript", async () => {
    const user = userEvent.setup()
    const message = userWithAttachment("look at this", { mime: "image/png", filename: "screen.png", dataUrl: "data:image/png;base64,A", bytes: 1 })
    const { container } = render(<MessageView message={message} processOpen={false} processOnly={false} />)
    await user.click(container.querySelector(".image-thumb-open") as HTMLElement)
    const preview = screen.getByRole("dialog", { name: "Preview of screen.png" })
    expect(preview.parentElement).toBe(document.body)
    expect(container.contains(preview)).toBe(false)
  })

  it("keeps an edit open when the preview of one of its images is pressed, and ends it on a press elsewhere", async () => {
    const user = userEvent.setup()
    const message = userWithAttachment("look at this", { mime: "image/png", filename: "screen.png", dataUrl: "data:image/png;base64,A", bytes: 1 })
    const { container } = render(<MessageView message={message} processOpen={false} processOnly={false} onEditMessage={vi.fn()} />)
    await user.click(container.querySelector(".msg.role-user") as HTMLElement)
    expect(container.querySelector("textarea")).not.toBeNull()
    await user.click(container.querySelector(".promptbox .image-thumb-open") as HTMLElement)
    const preview = screen.getByRole("dialog")
    fireEvent.pointerDown(preview)
    expect(container.querySelector("textarea")).not.toBeNull()
    fireEvent.pointerDown(document.body)
    expect(container.querySelector("textarea")).toBeNull()
  })

  it("forwards preserved mentions whose token still appears in the edited text", async () => {
    const user = userEvent.setup()
    const onEditMessage = vi.fn()
    const message = userWithMentions("@src/foo.ts please explain", ["src/foo.ts"])
    const { container } = render(
      <MessageView
        message={message}
        processOpen={false}
        processOnly={false}
        onEditMessage={onEditMessage}
      />,
    )
    await user.click(container.querySelector(".msg.role-user") as HTMLElement)
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement
    await user.clear(textarea)
    await user.type(textarea, "@src/foo.ts rewrite it")
    await user.click(screen.getByRole("button", { name: "Save & regenerate" }))
    expect(onEditMessage).toHaveBeenCalledWith("u-mention", "@src/foo.ts rewrite it", ["src/foo.ts"], undefined, undefined)
  })

  it("drops mentions whose @token was deleted in the edited text", async () => {
    const user = userEvent.setup()
    const onEditMessage = vi.fn()
    const message = userWithMentions("@src/foo.ts something", ["src/foo.ts"])
    const { container } = render(
      <MessageView
        message={message}
        processOpen={false}
        processOnly={false}
        onEditMessage={onEditMessage}
      />,
    )
    await user.click(container.querySelector(".msg.role-user") as HTMLElement)
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement
    await user.clear(textarea)
    await user.type(textarea, "no mentions here")
    await user.click(screen.getByRole("button", { name: "Save & regenerate" }))
    expect(onEditMessage).toHaveBeenCalledWith("u-mention", "no mentions here", undefined, undefined, undefined)
  })

  it("re-derives attachments and forwards them when their label is still in the text", async () => {
    const user = userEvent.setup()
    const onEditMessage = vi.fn()
    const att = {
      mime: "image/png",
      filename: "screen.png",
      dataUrl: "data:image/png;base64,AQID",
      bytes: 3,
    }
    const message = userWithAttachment("@screen.png look at this", att)
    const { container } = render(
      <MessageView
        message={message}
        processOpen={false}
        processOnly={false}
        onEditMessage={onEditMessage}
      />,
    )
    await user.click(container.querySelector(".msg.role-user") as HTMLElement)
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement
    await user.clear(textarea)
    await user.type(textarea, "@screen.png what is this")
    await user.click(screen.getByRole("button", { name: "Save & regenerate" }))
    expect(onEditMessage).toHaveBeenCalledTimes(1)
    const call = onEditMessage.mock.calls[0]
    expect(call?.[0]).toBe("u-att")
    expect(call?.[1]).toBe("@screen.png what is this")
    expect(call?.[2]).toBeUndefined()
    expect(call?.[3]).toHaveLength(1)
    expect(call?.[3]?.[0]?.filename).toBe("screen.png")
    expect(call?.[3]?.[0]?.dataUrl).toBe("data:image/png;base64,AQID")
  })

  it("renders @path tokens as .mention-chip spans in the read-only bubble", () => {
    const message: Message = {
      id: "u-render",
      role: "user",
      blocks: [{ type: "text", text: "look at @src/foo.ts please" }],
      backendID: "b1",
      mentions: ["src/foo.ts"],
    } as Message
    const { container } = render(
      <MessageView message={message} processOpen={false} processOnly={false} />,
    )
    const chip = container.querySelector(".user-text .mention-chip") as HTMLElement
    expect(chip).not.toBeNull()
    // The name alone, with the whole path a hover away. The `@` stays in the
    // text so the pill takes the room the composer's `@foo.ts` takes.
    expect(chip.textContent).toBe("@foo.ts")
    expect(chip.title).toBe("src/foo.ts")
    expect(chip.querySelector(".mention-at .codicon-file-code")).not.toBeNull()
    expect(chip.querySelector(".mention-dir")).toBeNull()
  })

  it("shows the folder of two mentioned files that share a name, and a chat by its title", () => {
    const message = {
      id: "u-pills",
      role: "user",
      blocks: [{ type: "text", text: "@src/chat/view.ts or @src/inline/view.ts as in @chat:Old_chat" }],
      backendID: "b1",
      mentions: ["src/chat/view.ts", "src/inline/view.ts"],
      conversationMentions: [{ label: "chat:Old_chat", id: "old" }],
    } as Message
    const { container } = render(<MessageView message={message} processOpen={false} processOnly={false} />)
    const chips = [...container.querySelectorAll(".user-text .mention-chip")] as HTMLElement[]
    expect(chips.map((c) => c.querySelector(".mention-dir")?.textContent ?? "")).toEqual(["chat/", "inline/", ""])
    expect(chips.map((c) => c.textContent)).toEqual(["@chat/view.ts", "@inline/view.ts", "@Old\u00A0chat"])
    expect(chips[2]!.querySelector(".codicon-comment-discussion")).not.toBeNull()
  })

  describe("a click on a pill", () => {
    function pillMessage(): Message {
      return {
        id: "u-open",
        role: "user",
        blocks: [{ type: "text", text: "@src/foo.ts#L5-9 with @src/bar.ts as in @chat:Old_chat and @chat:Gone" }],
        backendID: "b1",
        mentions: ["src/foo.ts#L5-9", "src/bar.ts"],
        conversationMentions: [
          { label: "chat:Old_chat", id: "old" },
          { label: "chat:Gone", id: "gone" },
        ],
      } as Message
    }
    function renderPills() {
      const post = vi.spyOn(vscode, "post").mockImplementation(() => {})
      const view = render(
        <MessageView
          message={pillMessage()}
          processOpen={false}
          processOnly={false}
          onEditMessage={vi.fn()}
          conversations={[{ id: "old", title: "Renamed since", updatedAt: Date.now() - 60_000 }]}
          activeConversationID="current"
        />,
      )
      const chips = [...view.container.querySelectorAll(".user-text .mention-chip")] as HTMLElement[]
      return { ...view, post, chips }
    }

    it("opens the file, at the lines the mention names, and leaves the message as it is", async () => {
      const user = userEvent.setup()
      const { container, post, chips } = renderPills()
      await user.click(chips[0]!)
      expect(post).toHaveBeenCalledWith({ type: "openFile", path: "src/foo.ts", lines: [5, 9] })
      await user.click(chips[1]!)
      expect(post).toHaveBeenLastCalledWith({ type: "openFile", path: "src/bar.ts", lines: undefined })
      // The message around the pill takes a click as "edit me".
      expect(container.querySelector(".msg.role-user")!.getAttribute("data-edit-phase")).toBe("view")
    })

    it("opens the chat, named on hover as it is titled today", async () => {
      const user = userEvent.setup()
      const { post, chips } = renderPills()
      expect(chips[2]!.title).toBe("Renamed since")
      await user.click(chips[2]!)
      expect(post).toHaveBeenCalledWith({ type: "openConversation", id: "old" })
    })

    it("still names a chat that is gone, and no longer offers to open it", async () => {
      const user = userEvent.setup()
      const { container, post, chips } = renderPills()
      expect(chips[3]!.textContent).toBe("@Gone")
      expect(chips[3]!.getAttribute("role")).toBeNull()
      await user.click(chips[3]!)
      expect(post).not.toHaveBeenCalled()
      // Not a control, so the click is the message's own.
      expect(container.querySelector(".msg.role-user")!.getAttribute("data-edit-phase")).toBe("editing")
    })

    it("opens from the keyboard without opening the message for editing", async () => {
      const user = userEvent.setup()
      const { container, post, chips } = renderPills()
      chips[1]!.focus()
      await user.keyboard("{Enter}")
      expect(post).toHaveBeenCalledWith({ type: "openFile", path: "src/bar.ts", lines: undefined })
      expect(container.querySelector(".msg.role-user")!.getAttribute("data-edit-phase")).toBe("view")
    })
  })

  it("renders a quiet Stopped line for a stopped reply", () => {
    const message: Message = {
      id: "a-stop",
      role: "assistant",
      blocks: [{ type: "text", text: "I was working on this when…" }],
      stopped: true,
    } as Message
    const { container } = render(
      <MessageView message={message} processOpen={false} processOnly={false} />,
    )
    const line = container.querySelector(".turn-status.is-stopped")
    expect(line).not.toBeNull()
    expect(line!.textContent).toBe("Stopped")
    expect(container.querySelector(".turn-status.is-failed")).toBeNull()
  })

  it("stopped overrides error: shows only Stopped when both fields are set", () => {
    // Race-state message: it has both the stopped flag and an "Aborted"
    // error string. One Stopped line, and no failure.
    const message: Message = {
      id: "a-both",
      role: "assistant",
      blocks: [],
      stopped: true,
      error: "Aborted",
    } as Message
    const { container } = render(
      <MessageView message={message} processOpen={false} processOnly={false} />,
    )
    expect(container.querySelectorAll(".turn-status")).toHaveLength(1)
    expect(container.querySelector(".turn-status")!.classList.contains("is-stopped")).toBe(true)
  })

  it("legacy: error='Aborted' (without stopped flag) renders as Stopped", () => {
    // Persisted message from before the abort fix shipped: only carries the
    // `error: "Aborted"` string. Treat it as Stopped.
    const message: Message = {
      id: "a-legacy",
      role: "assistant",
      blocks: [],
      error: "Aborted",
    } as Message
    const { container } = render(
      <MessageView message={message} processOpen={false} processOnly={false} />,
    )
    expect(container.querySelector(".turn-status.is-stopped")).not.toBeNull()
    expect(container.querySelector(".turn-status.is-failed")).toBeNull()
  })

  it("a real error (not Aborted) is a Failed line with the message in full under it", () => {
    const message: Message = {
      id: "a-err",
      role: "assistant",
      blocks: [],
      error: "Network connection lost",
    } as Message
    const { container } = render(
      <MessageView message={message} processOpen={false} processOnly={false} />,
    )
    expect(container.querySelector(".turn-status.is-stopped")).toBeNull()
    const line = container.querySelector(".turn-status.is-failed")
    expect(line).not.toBeNull()
    expect(line!.querySelector(".turn-status-label")!.textContent).toBe("Failed")
    expect(line!.querySelector(".turn-status-detail")!.textContent).toBe("Network connection lost")
  })

  it("renders an attachment label as a chip in the read-only bubble too", () => {
    const message: Message = {
      id: "u-att-chip",
      role: "user",
      blocks: [
        { type: "attachment", mime: "image/png", filename: "screen.png", dataUrl: "data:image/png;base64,A", bytes: 1 },
        { type: "text", text: "@screen.png describe this" },
      ],
      backendID: "b1",
    } as Message
    const { container } = render(
      <MessageView message={message} processOpen={false} processOnly={false} />,
    )
    const chip = container.querySelector(".user-text .mention-chip")
    expect(chip).not.toBeNull()
    expect(chip!.textContent).toBe("@screen.png")
  })

  it("drops attachments whose label was deleted from the text", async () => {
    const user = userEvent.setup()
    const onEditMessage = vi.fn()
    const att = {
      mime: "application/pdf",
      filename: "notes.pdf",
      dataUrl: "data:application/pdf;base64,AQID",
      bytes: 3,
    }
    const message = userWithAttachment("@notes.pdf describe", att)
    const { container } = render(
      <MessageView
        message={message}
        processOpen={false}
        processOnly={false}
        onEditMessage={onEditMessage}
      />,
    )
    await user.click(container.querySelector(".msg.role-user") as HTMLElement)
    const textarea = container.querySelector("textarea") as HTMLTextAreaElement
    await user.clear(textarea)
    await user.type(textarea, "no attachments now")
    await user.click(screen.getByRole("button", { name: "Save & regenerate" }))
    expect(onEditMessage).toHaveBeenCalledWith("u-att", "no attachments now", undefined, undefined, undefined)
  })
})
