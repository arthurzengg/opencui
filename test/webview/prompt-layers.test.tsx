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

describe("fitPromptLayers height resizing", () => {
  it("does not collapse to auto on growth, and resets so deleted lines can shrink", () => {
    const style = { height: "", right: "" }
    const writes: string[] = []
    let height = ""
    Object.defineProperty(style, "height", {
      get: () => height,
      set: (value: string) => {
        height = value
        if (value === "auto") writes.push(value)
      },
    })
    const textarea = {
      value: "a",
      scrollHeight: 50,
      offsetWidth: 100,
      clientWidth: 100,
      scrollTop: 0,
      style,
    } as unknown as HTMLTextAreaElement

    fitPromptLayers(textarea, null)
    expect(height).toBe("50px")
    writes.length = 0

    textarea.value = "ab"
    fitPromptLayers(textarea, null)
    expect(writes).toEqual([])
    expect(height).toBe("50px")

    textarea.value = "a"
    textarea.scrollHeight = 30
    fitPromptLayers(textarea, null)
    expect(writes).toEqual(["auto"])
    expect(height).toBe("30px")
  })
})
