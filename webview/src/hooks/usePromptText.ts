import { useEffect, useLayoutEffect, useRef, useState } from "react"

/**
 * Size the textarea to its text and put the layer behind it on the same box.
 * The backdrop paints what belongs to the textarea's glyphs (mention pills,
 * link underlines), so it has to wrap and scroll exactly as the textarea
 * does. CSS caps the textarea (--message-max-height); past the cap it scrolls
 * and its scrollbar takes width, so the backdrop gives up the same width and
 * follows the scroll position. A backdrop sized by its own rule drew a
 * mention's highlight 55px away from its text in a ten-line prompt (#842).
 *
 * The textarea is size-contained (styles.css) so its content cannot dirty
 * layout outside the box; that also means its height is explicit, set here.
 * It goes back to auto first, every time: a box taller than its text reports
 * its own height as scrollHeight, and text can lose lines without losing a
 * character (a paste over several short lines, an earlier prompt recalled
 * with Up), so only measuring from auto says how tall the text is now.
 */
export function fitPromptLayers(textarea: HTMLTextAreaElement, backdrop: HTMLElement | null) {
  textarea.style.height = "auto"
  textarea.style.height = textarea.scrollHeight + "px"
  if (!backdrop) return
  const scrollbar = textarea.offsetWidth - textarea.clientWidth
  const right = scrollbar > 0 ? `${scrollbar}px` : ""
  if (backdrop.style.right !== right) backdrop.style.right = right
  if (backdrop.scrollTop !== textarea.scrollTop) backdrop.scrollTop = textarea.scrollTop
}

/**
 * Owns the prompt textarea's text state, refs, auto-resize, and the
 * post-mutation caret-restore mechanism used by chip insertion. Three
 * concerns rolled together because they're cross-coupled via the same
 * `ref` + `pendingCursor` ref handles — splitting them further would
 * just pass refs around between hooks.
 *
 * Caret restore pattern: any handler that wants to set the textarea's
 * caret position AFTER a `setText` call should set
 * `pendingCursor.current = <pos>`. A `useLayoutEffect` keyed on `text`
 * focuses the textarea, applies the position, and clears the ref. This
 * keeps caret manipulation deterministic across the React commit phase.
 */
export function usePromptText(initialText: string = "") {
  const [text, setText] = useState(initialText)
  const ref = useRef<HTMLTextAreaElement>(null)
  const backdropRef = useRef<HTMLDivElement>(null)
  const pendingCursor = useRef<number | null>(null)

  useLayoutEffect(() => {
    if (ref.current) fitPromptLayers(ref.current, backdropRef.current)
  }, [text])

  // A narrower panel wraps the same text onto more lines.
  useEffect(() => {
    const textarea = ref.current
    if (!textarea || typeof ResizeObserver === "undefined") return
    let width = textarea.offsetWidth
    const observer = new ResizeObserver(() => {
      if (textarea.offsetWidth === width) return
      width = textarea.offsetWidth
      fitPromptLayers(textarea, backdropRef.current)
    })
    observer.observe(textarea)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    if (pendingCursor.current !== null && ref.current) {
      ref.current.focus()
      ref.current.setSelectionRange(pendingCursor.current, pendingCursor.current)
      pendingCursor.current = null
    }
  }, [text])

  return { text, setText, ref, backdropRef, pendingCursor }
}
