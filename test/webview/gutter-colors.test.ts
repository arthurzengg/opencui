import { afterEach, describe, expect, it, vi } from "vitest"
import { reportGutterColors } from "../../webview/src/gutter-colors"

// VS Code writes the theme into the root element's style and rewrites it on
// a theme change; the two variables are the ones recorded from a webview in
// Dark 2026 and Dark Modern.
const root = document.documentElement
const theme = (added?: string, removed?: string) => {
  root.removeAttribute("style")
  root.style.setProperty("--vscode-editor-background", "#121314")
  if (added) root.style.setProperty("--vscode-editorGutter-addedBackground", added)
  if (removed) root.style.setProperty("--vscode-editorGutter-deletedBackground", removed)
}
/** Lets the MutationObserver's callback run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("the theme's gutter colours, reported to the host (#821)", () => {
  let stop = () => {}
  afterEach(() => {
    stop()
    root.removeAttribute("style")
  })

  it("reports them at the start and again when the theme changes", async () => {
    theme("#72c892", "#f28772")
    const report = vi.fn()
    stop = reportGutterColors(report)
    expect(report.mock.calls).toEqual([[{ added: "#72c892", removed: "#f28772" }]])

    theme("#2ea043", "#f85149")
    await settle()
    expect(report.mock.calls.at(-1)).toEqual([{ added: "#2ea043", removed: "#f85149" }])
    expect(report).toHaveBeenCalledTimes(2)
  })

  it("stays quiet while the colours are the ones it reported", async () => {
    theme("#72c892", "#f28772")
    const report = vi.fn()
    stop = reportGutterColors(report)
    // Any other variable changing rewrites the style too.
    root.style.setProperty("--vscode-editor-background", "#ffffff")
    await settle()
    expect(report).toHaveBeenCalledTimes(1)
  })

  it("reports nothing for a page that carries no theme, and nothing after it is stopped", async () => {
    theme()
    const report = vi.fn()
    stop = reportGutterColors(report)
    expect(report).not.toHaveBeenCalled()
    stop()
    theme("#72c892", "#f28772")
    await settle()
    expect(report).not.toHaveBeenCalled()
  })
})
