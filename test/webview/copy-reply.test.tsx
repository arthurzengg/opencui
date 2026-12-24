import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { MessageView } from "../../webview/src/components/MessageView"
import type { Message } from "../../webview/src/hooks/useChatState"
import { answerMarkdown } from "../../webview/src/process-text"

const css = readFileSync(resolve(__dirname, "../../webview/src/styles.css"), "utf8")

function ruleBody(selector: string): string {
  const open = css.indexOf(`\n${selector} {`)
  if (open < 0) throw new Error(`rule not found: ${selector}`)
  return css.slice(open, css.indexOf("}", open))
}

const read = { type: "tool", update: { callID: "c1", tool: "read", status: "completed", input: { filePath: "src/chat/stream.ts" } } }
const ANSWER = "## Why it reconnects\n\n- the watchdog reopens `stream.ts`"
const LINK = "See [the router](https://example.com/router)."

function reply(blocks: unknown[], more: Record<string, unknown> = {}): Message {
  return { id: "a1", role: "assistant", blocks, ...more } as unknown as Message
}

const worked = reply([
  { type: "reasoning", text: "The router owns the subscription." },
  { type: "text", text: "Reading the router first." },
  read,
  { type: "text", text: ANSWER },
  { type: "text", text: LINK },
])

const writeText = vi.fn()
beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined)
  // jsdom's navigator.clipboard is a read-only getter; install via defineProperty.
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const copyButton = () => screen.queryByRole("button", { name: "Copy reply as Markdown" })
/** Lets the clipboard's promise settle inside React's batch. */
const settle = () => act(async () => {})

describe("the answer as the model wrote it (#873)", () => {
  it("is the text after the last activity, one block after the other", () => {
    expect(answerMarkdown(worked.blocks)).toBe(`${ANSWER}\n\n${LINK}`)
  })

  it("is the whole reply when nothing but text was written", () => {
    expect(answerMarkdown(reply([{ type: "text", text: "  Done.\n" }]).blocks)).toBe("Done.")
  })

  it("is empty when the reply ends on activity or holds no words", () => {
    expect(answerMarkdown(reply([{ type: "text", text: "Let me check." }, read]).blocks)).toBe("")
    expect(answerMarkdown(reply([read, { type: "text", text: " \n" }]).blocks)).toBe("")
  })
})

describe("copying a reply (#873)", () => {
  it("copies the answer's Markdown and leaves the process out, with or without a cost to show", async () => {
    const { container } = render(<MessageView message={worked} processOpen={false} processOnly={false} />)
    expect(container.querySelector(".msg-usage")).toBeNull()
    fireEvent.click(copyButton()!)
    await settle()
    expect(writeText.mock.calls).toEqual([[`${ANSWER}\n\n${LINK}`]])
  })

  it("is offered only for a settled answer: not while it is written, not on a step, not when the reply ends on a tool", () => {
    const { rerender } = render(<MessageView message={reply(worked.blocks, { pending: true })} processOpen={false} processOnly={false} />)
    expect(copyButton()).toBeNull()
    rerender(<MessageView message={worked} processOpen={false} processOnly />)
    expect(copyButton()).toBeNull()
    rerender(<MessageView message={reply([{ type: "text", text: "Let me check." }, read])} processOpen={false} processOnly={false} />)
    expect(copyButton()).toBeNull()
  })

  it("stays on an earlier reply while a later turn runs, though its cost waits for the chat to settle", () => {
    const usage = { model: "m", cost: 0.0025, tokens: { input: 100, output: 50, reasoning: 0 } }
    const { container } = render(<MessageView message={reply(worked.blocks, { usage })} processOpen={false} processOnly={false} busy />)
    expect(container.querySelector(".msg-usage")).toBeNull()
    expect(copyButton()).not.toBeNull()
  })

  it("copies what a stopped reply had written, from its status line", async () => {
    const stopped = reply([{ type: "text", text: "It clears the moment the session shows" }], { stopped: true })
    const { container } = render(<MessageView message={stopped} processOpen={false} processOnly={false} />)
    const button = container.querySelector<HTMLButtonElement>(".turn-status-row .turn-status-side .msg-copy")!
    fireEvent.click(button)
    await settle()
    expect(writeText).toHaveBeenCalledWith("It clears the moment the session shows")
  })

  it("shows a check in the icon's place for a moment, then the icon again", async () => {
    vi.useFakeTimers()
    const { container } = render(<MessageView message={worked} processOpen={false} processOnly={false} />)
    const button = copyButton()!
    expect(container.querySelector(".msg-copy .codicon-copy")).not.toBeNull()
    fireEvent.click(button)
    await settle()
    expect(button).toHaveAccessibleName("Copied")
    expect(container.querySelector(".msg-copy .codicon-check")).not.toBeNull()
    expect(container.querySelector(".msg-copy .codicon-copy")).toBeNull()
    act(() => vi.advanceTimersByTime(1199))
    expect(button).toHaveAccessibleName("Copied")
    act(() => vi.advanceTimersByTime(1))
    expect(button).toHaveAccessibleName("Copy reply as Markdown")
    expect(container.querySelector(".msg-copy .codicon-copy")).not.toBeNull()
  })

  it("says nothing was copied when the clipboard refuses", async () => {
    writeText.mockRejectedValue(new Error("denied"))
    render(<MessageView message={worked} processOpen={false} processOnly={false} />)
    fireEvent.click(copyButton()!)
    await settle()
    expect(copyButton()).not.toBeNull()
    expect(screen.queryByRole("button", { name: "Copied" })).toBeNull()
  })
})

// jsdom lays nothing out: these are the declarations that keep the foot of a
// reply the same size whatever it holds (#766).
describe("the copy action's box (#873)", () => {
  const px = (body: string, property: string) => Number(new RegExp(`\\n\\s*${property}:\\s*([\\d.]+)px`).exec(body)?.[1])

  it("is as tall as the cost chip and never flexes, so the icon, the check and the cost come and go without moving the row", () => {
    const copy = ruleBody(".msg-copy")
    const chip = ruleBody(".msg-usage")
    const chipHeight = px(chip, "line-height") + 2 * px(chip, "border")
    expect(chipHeight).toBeGreaterThan(0)
    expect(px(copy, "height")).toBe(chipHeight)
    expect(px(copy, "width")).toBeGreaterThan(0)
    expect(copy).toContain("flex: none")
  })

  it("sits where the reply's text ends and leaves the cost in the far corner", () => {
    expect(ruleBody(".msg-copy")).toMatch(/margin:\s*0 auto 0 /)
    expect(ruleBody(".msg-foot")).toContain("justify-content: flex-end")
    expect(ruleBody(".turn-status .msg-copy")).toContain("margin: 0")
  })
})
