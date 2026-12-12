/**
 * Keeps text selected in the panel copyable in VS Code 1.143 (#837).
 *
 * Before that version runs Copy for a webview whose focus sits on the body,
 * it puts focus back on the element focused last, usually the composer, and
 * a text field that takes focus replaces the document's selection. Copy then
 * ran on nothing, from the keyboard and from a context menu alike. VS Code
 * 1.144 leaves focus alone while text is selected.
 *
 * VS Code does both steps in one script, and the document reports a changed
 * selection only after a script has ended. So the selection last reported is
 * still the one the field replaced: it is put back when Copy is asked for
 * before the script that focused the field ends, with focus returned to
 * where it was. Answers a function that removes the listeners.
 */
export function keepSelectionForCopy(doc: Document = document): () => void {
  let reported: Range | undefined
  let replaced: Range | undefined
  const onSelectionChange = () => {
    const selection = doc.getSelection()
    reported = selection && !selection.isCollapsed ? selection.getRangeAt(0).cloneRange() : undefined
  }
  const onFocusIn = (event: FocusEvent) => {
    const field = event.target
    if (!reported || !(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) return
    replaced = reported
    // Runs once no script is left on the stack: at once after a click or a
    // Tab, and only after the Copy when a script focused the field.
    queueMicrotask(() => {
      replaced = undefined
    })
  }
  const onCopy = () => {
    const selection = doc.getSelection()
    if (!replaced || !selection) return
    if (doc.activeElement instanceof HTMLElement) doc.activeElement.blur()
    selection.removeAllRanges()
    selection.addRange(replaced)
  }
  doc.addEventListener("selectionchange", onSelectionChange)
  doc.addEventListener("focusin", onFocusIn, true)
  doc.addEventListener("copy", onCopy, true)
  return () => {
    doc.removeEventListener("selectionchange", onSelectionChange)
    doc.removeEventListener("focusin", onFocusIn, true)
    doc.removeEventListener("copy", onCopy, true)
  }
}
