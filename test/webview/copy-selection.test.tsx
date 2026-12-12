import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { cleanup, render } from "@testing-library/react"
import App from "../../webview/src/App"
import { keepSelectionForCopy } from "../../webview/src/copy-selection"
import { post } from "./host-messages"

const selection = () => document.getSelection()!
/** The document reports a changed selection in a task of its own. */
const reported = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * What the webview shell of VS Code 1.143 runs for Copy while focus is on the
 * body, read from the 1.143.1 build: focus the element focused last, then the
 * copy command, in one script.
 */
function copyAsVsCode143(focusedLast: HTMLElement) {
  focusedLast.focus({ preventScroll: true })
  document.activeElement!.dispatchEvent(new Event("copy", { bubbles: true, cancelable: true }))
}

describe("copying selected text in VS Code 1.143 (#837)", () => {
  // Chromium has replaced the selection by the time a text field's focus
  // events run (traced in a real window). jsdom replaces it after them.
  const replaceSelection = (event: Event) => {
    if (event.target instanceof HTMLTextAreaElement) selection().removeAllRanges()
  }
  beforeEach(() => document.addEventListener("focus", replaceSelection, true))

  let stop = () => {}
  afterEach(() => {
    document.removeEventListener("focus", replaceSelection, true)
    stop()
    stop = () => {}
    cleanup()
    selection().removeAllRanges()
    document.body.innerHTML = ""
  })

  function page() {
    document.body.innerHTML = "<p>The reply</p><textarea></textarea><button>Fold</button>"
    stop = keepSelectionForCopy()
    return {
      text: document.querySelector("p")!,
      field: document.querySelector("textarea")!,
      button: document.querySelector("button")!,
    }
  }

  it("copies a reply's text though the composer is given focus first", async () => {
    const { container } = render(<App />)
    await post({ type: "userMessage", id: "u1", text: "hello" })
    await post({ type: "assistantStart", id: "a1" })
    await post({ type: "textDelta", id: "a1", delta: "The subscription is opened in the stream module." })
    await post({ type: "assistantDone", id: "a1" })
    await post({ type: "sessionIdle" })
    selection().selectAllChildren(container.querySelector(".msg.role-assistant .md p")!)
    await reported()

    copyAsVsCode143(container.querySelector<HTMLTextAreaElement>(".promptbox textarea")!)
    expect(selection().toString()).toBe("The subscription is opened in the stream module.")
    expect(document.activeElement).toBe(document.body)
  })

  it("leaves a Copy alone once the script that focused the field has ended", async () => {
    const { text, field } = page()
    selection().selectAllChildren(text)
    await reported()

    // A click into the composer, and Cmd+C some time later.
    field.focus()
    await Promise.resolve()
    field.dispatchEvent(new Event("copy", { bubbles: true, cancelable: true }))
    expect(selection().toString()).toBe("")
    expect(document.activeElement).toBe(field)
  })

  it("leaves focus in the field when no text was selected", async () => {
    const { text, field } = page()
    selection().collapse(text.firstChild, 3)
    await reported()

    copyAsVsCode143(field)
    expect(document.activeElement).toBe(field)
  })

  // A button that takes focus replaces no selection in a browser (jsdom
  // drops it all the same), so there is nothing to put back.
  it("leaves focus on a button", async () => {
    const { text, button } = page()
    selection().selectAllChildren(text)
    await reported()

    copyAsVsCode143(button)
    expect(document.activeElement).toBe(button)
  })

  it("stops when told to", async () => {
    const { text, field } = page()
    stop()
    selection().selectAllChildren(text)
    await reported()

    copyAsVsCode143(field)
    expect(selection().toString()).toBe("")
  })
})
