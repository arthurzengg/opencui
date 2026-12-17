import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, it, expect, vi, afterEach } from "vitest"
import { render, screen, cleanup, fireEvent, act } from "@testing-library/react"
import App from "../../webview/src/App"
import { MessageView } from "../../webview/src/components/MessageView"
import { waitText } from "../../webview/src/components/TurnStatus"
import type { Message } from "../../webview/src/hooks/useChatState"
import { vscode } from "../../webview/src/vscode"
import { post } from "./host-messages"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const pending = { id: "a1", role: "assistant", blocks: [], pending: true } as unknown as Message
const css = readFileSync(path.resolve(__dirname, "../../webview/src/styles.css"), "utf8")
const rule = (selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return css.match(new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`))?.[1] ?? ""
}

describe("a provider retry being waited out (#611, #850)", () => {
  it("takes the thinking line's place, with the countdown, the attempt and the provider's words each in a place of their own", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-09-10T12:00:00Z"))
    const next = Date.now() + 12_000
    const { container } = render(
      <MessageView
        message={pending}
        processOpen={false}
        processOnly={false}
        retry={{ attempt: 2, message: "Provider is overloaded", next }}
      />,
    )
    expect(container.querySelector(".process")).toBeNull()
    const line = screen.getByRole("status")
    expect(line.querySelector(".turn-status-label")!.textContent).toBe("Retrying in 12s")
    expect(line.querySelector(".turn-status-attempt")!.textContent).toBe("attempt 2")
    expect(line.querySelector(".turn-status-detail")!.textContent).toBe("Provider is overloaded")
    expect(line.querySelector(".turn-status-ring")).not.toBeNull()
    act(() => {
      vi.advanceTimersByTime(3000)
    })
    expect(line.querySelector(".turn-status-label")!.textContent).toBe("Retrying in 9s")
    // The attempt is out: no count, and the trace's spinner where the ring was.
    act(() => {
      vi.advanceTimersByTime(20_000)
    })
    expect(line.querySelector(".turn-status-label")!.textContent).toBe("Retrying")
    expect(line.querySelector(".turn-status-ring")).toBeNull()
    expect(line.querySelector(".codicon-loading")).not.toBeNull()
  })

  it("keeps the ticking count out of what a screen reader is read", () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-09-10T12:00:00Z"))
    render(<MessageView message={pending} processOpen={false} processOnly={false} retry={{ attempt: 1, message: "Overloaded", next: Date.now() + 5000 }} />)
    expect(screen.getByRole("status").querySelector(".turn-status-time")!.getAttribute("aria-hidden")).toBe("true")
  })

  it("says a wait the way a person would", () => {
    expect([9, 59, 60, 245, 3599, 3600, 7200, 9060].map(waitText)).toEqual(["9s", "59s", "1m 00s", "4m 05s", "59m 59s", "1h 00m", "2h 00m", "2h 31m"])
  })

  it("shows an account limit's text and opens its link through onOpenLink", () => {
    const onOpenLink = vi.fn()
    render(
      <MessageView
        message={pending}
        processOpen={false}
        processOnly={false}
        onOpenLink={onOpenLink}
        retry={{
          attempt: 1,
          message: "Usage limit reached.",
          next: 0,
          action: {
            title: "Go limit reached",
            message: "It will reset in 2 hours.",
            label: "open settings",
            link: "https://opencode.ai/workspace/w/go",
          },
        }}
      />,
    )
    const details = [...screen.getByRole("status").querySelectorAll(".turn-status-detail")].map((el) => el.textContent)
    expect(details).toEqual(["Usage limit reached.", "Go limit reached. It will reset in 2 hours."])
    fireEvent.click(screen.getByRole("link", { name: "Open settings" }))
    expect(onOpenLink).toHaveBeenCalledWith("https://opencode.ai/workspace/w/go")
  })

  it("says an account limit once when its text repeats the provider's", () => {
    render(
      <MessageView
        message={pending}
        processOpen={false}
        processOnly={false}
        retry={{ attempt: 1, message: "Usage limit reached.", next: 0, action: { title: "Go limit reached", message: "Usage limit reached.", label: "open settings" } }}
      />,
    )
    const details = [...screen.getByRole("status").querySelectorAll(".turn-status-detail")].map((el) => el.textContent)
    expect(details).toEqual(["Go limit reached. Usage limit reached."])
  })

  it("rests the light on the live line while the wait lasts", () => {
    const working = { ...pending, blocks: [{ type: "reasoning", text: "Reading the stream." }] } as unknown as Message
    const { container, rerender } = render(<MessageView message={working} processOpen={false} processOnly={false} />)
    expect(container.querySelector(".process")!.classList.contains("is-live")).toBe(true)
    rerender(<MessageView message={working} processOpen={false} processOnly={false} retry={{ attempt: 1, message: "Overloaded", next: 0 }} />)
    expect(container.querySelector(".process")!.classList.contains("is-live")).toBe(false)
  })

  it("keeps the thinking line when there is no retry", () => {
    const { container } = render(<MessageView message={pending} processOpen={false} processOnly={false} />)
    expect(container.querySelector(".process.is-bare")).not.toBeNull()
    expect(container.querySelector(".turn-status")).toBeNull()
  })

  it("renders nothing for a retry on a settled message", () => {
    const settled = { ...pending, pending: false } as Message
    const { container } = render(
      <MessageView message={settled} processOpen={false} processOnly={false} retry={{ attempt: 1, message: "x", next: 0 }} />,
    )
    expect(container.querySelector(".turn-status")).toBeNull()
  })
})

describe("a turn that ended short of done (#850)", () => {
  const stopped = { id: "a1", role: "assistant", blocks: [{ type: "text", text: "It clears the moment the session shows" }], stopped: true } as unknown as Message
  const usage = { cost: 0.021, tokens: { input: 8200, output: 120, reasoning: 40 } }

  it("offers Retry on a stopped reply once the chat is idle, for that reply", () => {
    const onRetry = vi.fn()
    const { rerender } = render(<MessageView message={stopped} processOpen={false} processOnly={false} busy onRetry={onRetry} />)
    // Still stopping: the server has not confirmed, and nothing can be resent yet.
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
    rerender(<MessageView message={stopped} processOpen={false} processOnly={false} onRetry={onRetry} />)
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetry).toHaveBeenCalledWith("a1")
  })

  it("offers Retry on a failed reply too, and not while a turn runs", () => {
    const failed = { id: "a2", role: "assistant", blocks: [], error: "Provider is overloaded" } as unknown as Message
    const onRetry = vi.fn()
    const { rerender } = render(<MessageView message={failed} processOpen={false} processOnly={false} busy onRetry={onRetry} />)
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
    rerender(<MessageView message={failed} processOpen={false} processOnly={false} onRetry={onRetry} />)
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetry).toHaveBeenCalledWith("a2")
  })

  it("sends a failed turn's prompt again as it was, files and all", async () => {
    const posted = vi.spyOn(vscode, "post")
    render(<App />)
    await post(
      { type: "userMessage", id: "u1", text: "Why does @src/chat/stream.ts retry?", mentions: ["src/chat/stream.ts"] },
      { type: "assistantStart", id: "a1" },
      { type: "assistantError", id: "a1", message: "Provider is overloaded" },
      { type: "assistantDone", id: "a1" },
      { type: "sessionIdle" },
    )
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(posted.mock.calls.map(([msg]) => msg).filter((msg) => msg.type === "editMessage")).toEqual([
      expect.objectContaining({ type: "editMessage", id: "u1", text: "Why does @src/chat/stream.ts retry?", mentions: ["src/chat/stream.ts"] }),
    ])
  })

  it("puts what the turn cost at the end of the line's own row", () => {
    const { container } = render(<MessageView message={stopped} processOpen={false} processOnly={false} turnUsage={usage} />)
    expect(container.querySelectorAll(".msg-usage")).toHaveLength(1)
    expect(container.querySelector(".turn-status-row .turn-status-side .msg-usage")).not.toBeNull()
  })
})

describe("the status line's box (#850)", () => {
  it("is the thinking line's, so a wait beginning or ending moves nothing", () => {
    const margin = (text: string) => text.match(/margin:\s*([^;]+);/)?.[1]
    const line = (text: string) => text.match(/line-height:\s*([^;]+);/)?.[1]
    expect(margin(rule(".turn-status"))).toBe(margin(rule(".process")))
    expect(line(rule(".turn-status"))).toBe(line(rule(".process-head")))
    expect(rule(".turn-status-glyph")).toContain(`height: ${line(rule(".process-head"))}`)
  })

  it("arrives only as a waiting line: a settled turn's line is there when a transcript opens", () => {
    const animated = [...css.matchAll(/^([^\n{}]*\.turn-status[^\n{}]*)\{[^{}]*animation:\s*process-line-in[^{}]*\}/gm)].map((m) => m[1].trim())
    expect(animated).toEqual([".turn-status.is-waiting"])
  })
})
