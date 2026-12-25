import { useEffect, useLayoutEffect, useRef, useState } from "react"

type FitState = { length: number }
const fitState = new WeakMap<HTMLTextAreaElement, FitState>()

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
 * Only collapse to auto when the text shrank or the box width changed:
 * resetting to auto on every keystroke forced two synchronous document
 * layouts per character. Growing text can be measured at its current height
 * because scrollHeight reports the taller content.
 */
export function fitPromptLayers(
  textarea: HTMLTextAreaElement,
  backdrop: HTMLElement | null,
  resetHeight = false,
) {
  const length = textarea.value.length
  const previous = fitState.get(textarea)
  if (!previous || resetHeight || length < previous.length) {
    textarea.style.height = "auto"
  }
  const height = textarea.scrollHeight + "px"
  if (textarea.style.height !== height) textarea.style.height = height
  fitState.set(textarea, { length })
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
      // The wrap width changed, so the line count can shrink as well as grow.
      fitPromptLayers(textarea, backdropRef.current, true)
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
