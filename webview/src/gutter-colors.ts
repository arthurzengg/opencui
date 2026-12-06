/** The theme's gutter colours for added and deleted lines, as VS Code hands them to a webview. */
const ADDED = "--vscode-editorGutter-addedBackground"
const REMOVED = "--vscode-editorGutter-deletedBackground"

/**
 * Reports the theme's gutter colours, now and whenever the theme changes, so
 * the host can draw the review's gutter marks in them: a gutter icon cannot
 * take a theme colour, and only a webview can read one (#821). Answers a
 * function that stops the reports.
 */
export function reportGutterColors(report: (colors: { added: string; removed: string }) => void): () => void {
  const root = document.documentElement
  let last = ""
  const read = () => {
    const style = getComputedStyle(root)
    const added = style.getPropertyValue(ADDED).trim()
    const removed = style.getPropertyValue(REMOVED).trim()
    if (!added || !removed || `${added} ${removed}` === last) return
    last = `${added} ${removed}`
    report({ added, removed })
  }
  read()
  if (typeof MutationObserver === "undefined") return () => {}
  // VS Code writes the theme into the root element's style, again on every theme change.
  const observer = new MutationObserver(read)
  observer.observe(root, { attributes: true, attributeFilter: ["style"] })
  return () => observer.disconnect()
}
