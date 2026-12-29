import { describe, it, expect, vi, afterEach } from "vitest"
import { render, screen, cleanup, fireEvent } from "@testing-library/react"
import { PromptBox } from "../../webview/src/components/PromptBox"
import { fitPromptLayers } from "../../webview/src/hooks/usePromptText"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

/**
 * jsdom lays nothing out, so the textarea's geometry is given: a prompt whose
 * text is 300px tall in a box CSS caps lower, 354px wide with an 11px
 * scrollbar. Those are the figures measured in the built webview (#842).
 */
function overflowingTextarea() {
  const proto = HTMLTextAreaElement.prototype
  vi.spyOn(proto, "scrollHeight", "get").mockReturnValue(300)
  vi.spyOn(proto, "offsetWidth", "get").mockReturnValue(354)
  vi.spyOn(proto, "clientWidth", "get").mockReturnValue(343)
}

describe("the layer behind the composer's text (#842)", () => {
  it("gives up the width the textarea's scrollbar takes and sets no height of its own", () => {
    overflowingTextarea()
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    const backdrop = container.querySelector(".promptbox-backdrop") as HTMLElement
    fireEvent.change(textarea, { target: { value: "a long prompt" } })
    expect(backdrop.style.right).toBe("11px")
    // The cap is CSS's alone: a second limit in the script sized the backdrop
    // 40px taller than the textarea, and the two scrolled apart.
    expect(textarea.style.height).toBe("300px")
    expect(backdrop.style.height).toBe("")
  })

  it("follows the textarea's scroll position after an edit as well as on scroll", () => {
    overflowingTextarea()
    const { container } = render(<PromptBox busy={false} onSend={vi.fn()} onAbort={vi.fn()} />)
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement
    const backdrop = container.querySelector(".promptbox-backdrop") as HTMLElement
    textarea.scrollTop = 147
    fireEvent.change(textarea, { target: { value: "typing at the end scrolls the textarea" } })
    expect(backdrop.scrollTop).toBe(147)
    textarea.scrollTop = 60
    fireEvent.scroll(textarea)
    expect(backdrop.scrollTop).toBe(60)
  })
})

// A size-contained box that is taller than its text reports its own height
// as scrollHeight. The figures are measured in the built webview: a draft of
// seven short lines (49 characters) is 117px tall, the one sentence of 52
// characters that replaces it 48px.
describe("the composer's height under size containment (#870)", () => {
  function containedTextarea(value: string, contentHeight: number) {
    let set: number | undefined
    const content = { height: contentHeight }
    const style = {
      right: "",
      get height() {
        return set === undefined ? "auto" : `${set}px`
      },
      set height(value: string) {
        set = value === "auto" ? undefined : parseFloat(value)
      },
    }
    const textarea = {
      value,
      offsetWidth: 100,
      clientWidth: 100,
      scrollTop: 0,
      style,
      get scrollHeight() {
        return Math.max(content.height, set ?? 0)
      },
    } as unknown as HTMLTextAreaElement
    return { textarea, content }
  }

  it("follows the text down when it loses lines without losing a character", () => {
    const { textarea, content } = containedTextarea("one\ntwo\nthree\nfour\nfive\nsix\nand a seventh line", 117)
    fitPromptLayers(textarea, null)
    expect(textarea.style.height).toBe("117px")
    // Pasted over the whole draft, or recalled with Up.
    textarea.value = "one sentence that is longer than the draft it replaces"
    content.height = 48
    fitPromptLayers(textarea, null)
    expect(textarea.style.height).toBe("48px")
  })
})
