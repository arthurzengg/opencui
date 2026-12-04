import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render } from "@testing-library/react"
import App from "../../webview/src/App"
import { vscode } from "../../webview/src/vscode"

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  document.documentElement.removeAttribute("style")
})

describe("what the panel sends the host for the review", () => {
  it("reports the theme's gutter colours when it starts (#821)", () => {
    const posted = vi.spyOn(vscode, "post")
    document.documentElement.style.setProperty("--vscode-editorGutter-addedBackground", "#72c892")
    document.documentElement.style.setProperty("--vscode-editorGutter-deletedBackground", "#f28772")
    render(<App />)
    expect(posted.mock.calls.map(([msg]) => msg)).toContainEqual({ type: "gutterColors", added: "#72c892", removed: "#f28772" })
  })
})
