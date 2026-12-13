import { useEffect, useLayoutEffect, type RefObject } from "react"
import { cutPillWindows } from "../pill-windows"

/**
 * Keeps the windows over the composer's pills where the pills are: after
 * every commit (text, a pill picked, the selection reaching into one), when
 * the layer behind changes size, and, through the function it returns, when
 * the textarea scrolls.
 */
export function usePillWindows(textarea: RefObject<HTMLTextAreaElement | null>, backdrop: RefObject<HTMLElement | null>) {
  const cut = () => {
    if (textarea.current && backdrop.current) cutPillWindows(textarea.current, backdrop.current)
  }
  useLayoutEffect(cut)
  useEffect(() => {
    const layer = backdrop.current
    if (!layer || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(cut)
    observer.observe(layer)
    return () => observer.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return cut
}
