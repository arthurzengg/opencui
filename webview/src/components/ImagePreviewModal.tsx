import { useEffect } from "react"
import { createPortal } from "react-dom"

type Props = {
  src: { dataUrl: string; filename: string } | null
  onClose: () => void
}

/**
 * Lightweight image lightbox. Renders a fullscreen dim overlay with the
 * image centered; clicking the backdrop or pressing Esc closes it. The
 * image itself is `stopPropagation`'d so clicking the picture doesn't
 * dismiss. Used by both the prompt-box thumbnail strip and the
 * sent-bubble attachment tile.
 *
 * Drawn on the body, not where it is rendered from: a sent message sits
 * inside the transcript, whose paint containment makes it the box a fixed
 * overlay is placed against (the preview opened far out of view, #870), and
 * inside the pinned bubble's stacking context, which lies under the dock.
 */
export function ImagePreviewModal({ src, onClose }: Props) {
  useEffect(() => {
    if (!src) return
    // preventDefault marks the Esc consumed so the window-level
    // Esc-to-stop listener closes the preview instead of stopping the turn.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      e.preventDefault()
      onClose()
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [src, onClose])

  if (!src) return null
  return createPortal(
    <div
      className="image-preview-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`Preview of ${src.filename}`}
      onClick={onClose}
    >
      <button
        type="button"
        className="image-preview-close"
        aria-label="Close preview"
        title="Close (Esc)"
        onClick={(e) => {
          e.stopPropagation()
          onClose()
        }}
      >
        <span className="codicon codicon-close" aria-hidden="true" />
      </button>
      <img
        className="image-preview-img"
        src={src.dataUrl}
        alt={src.filename}
        onClick={(e) => e.stopPropagation()}
      />
    </div>,
    document.body,
  )
}
