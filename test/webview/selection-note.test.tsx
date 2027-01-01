import { afterEach, describe, expect, it } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import App from "../../webview/src/App"
import { selectionNote } from "../../webview/src/components/SelectionNote"
import { post } from "./host-messages"

afterEach(cleanup)

// A conversation keeps the model, effort and agent it last ran on; when the
// server no longer lists one, a line above the composer says so (#887).
describe("what a conversation ran on that is gone", () => {
  it("names the model and what the next prompt uses in its place", () => {
    expect(selectionNote({ model: "anthropic/claude-sonnet-5-5", modelVariant: "low", unavailable: { model: "openai/gpt-5.5" } })).toBe(
      "GPT-5.5 is no longer available. The next prompt uses Sonnet 5.5.",
    )
  })

  it("names a model and an agent together, and opencode's defaults when nothing stands in", () => {
    expect(selectionNote({ unavailable: { model: "openai/gpt-5.5", agent: "plan" } })).toBe(
      "GPT-5.5 and the Plan agent are no longer available. The next prompt uses opencode's default model with the default agent.",
    )
    expect(selectionNote({ model: "openai/gpt-5.5", agent: "build", unavailable: { agent: "plan" } })).toBe(
      "The Plan agent is no longer available. The next prompt uses the Build agent.",
    )
  })

  it("names an effort its model no longer offers", () => {
    expect(selectionNote({ model: "anthropic/claude-sonnet-5-5", unavailable: { modelVariant: "high" } })).toBe(
      "High effort for Sonnet 5.5 is no longer available. The next prompt uses the model's default effort.",
    )
  })

  it("says nothing while everything the conversation ran on is listed", () => {
    expect(selectionNote({ model: "openai/gpt-5.5", agent: "build" })).toBeUndefined()
  })

  it("shows above the composer, and Change opens the model picker", async () => {
    const { container } = render(<App />)
    await post(
      { type: "restore", conversationID: "c1", messages: [{ id: "u1", role: "user", blocks: [{ type: "text", text: "hello" }] }] },
      { type: "selection", selection: { model: "anthropic/claude-sonnet-5-5", unavailable: { model: "openai/gpt-5.5" } } },
    )
    const note = container.querySelector(".bottom-dock > .selection-note")!
    expect(note.getAttribute("role")).toBe("status")
    expect(note.textContent).toContain("GPT-5.5 is no longer available.")
    expect(screen.queryByRole("dialog", { name: /select model/i })).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Change" }))
    // The picker opens once the click is over: it closes at a click outside it.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(screen.getByRole("dialog", { name: /select model/i })).toBeTruthy()

    await post({ type: "selection", selection: { model: "anthropic/claude-sonnet-5-5" } })
    expect(screen.queryByText(/no longer available/)).toBeNull()
  })
})
