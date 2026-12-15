/**
 * The composer's textarea paints its own text, the `@` of every mention
 * included, and the layer behind it paints the pills. For a pill's icon to
 * stand where its `@` is, and its folder to read dimmed, the textarea must
 * paint nothing there: a mask cuts a window in it over each pill's lead (the
 * `@` and the folder), and the layer behind shows through (#841).
 *
 * Drawing all the text in the layer behind, under a textarea with a
 * transparent fill, was tried and dropped. An IME's composition highlight is
 * the textarea's and covered the text being composed, and its underline takes
 * the fill colour. This way the textarea stays what paints text, so the
 * caret, a selection, an IME and spell marks are the browser's own, and a
 * layer out of step can only misplace an icon.
 */

export type PillWindow = { x: number; y: number; w: number; h: number }

/**
 * Kept of a pill's first window on the left: the caret is drawn there when it
 * stands before the pill, and the `@` has no ink that close to its edge.
 */
const CARET_ROOM = 1

const PROPERTIES = ["mask-image", "mask-position", "mask-size", "mask-repeat", "mask-composite"]

type Box = { left: number; top: number; right: number; bottom: number }

/** A lead's boxes, one for each line it is on: the `@` and the folder are boxes of their own on a line. */
function lines(rects: Box[]): Box[] {
  const out: Box[] = []
  for (const r of [...rects].sort((a, b) => a.top - b.top || a.left - b.left)) {
    const last = out[out.length - 1]
    if (last && Math.abs(last.top - r.top) < 1 && r.left - last.right < 1) {
      last.right = Math.max(last.right, r.right)
      last.bottom = Math.max(last.bottom, r.bottom)
    } else out.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom })
  }
  return out
}

/** Where the textarea must not paint, in its own box's coordinates. */
export function pillWindows(textarea: Element, backdrop: Element): PillWindow[] {
  const leads = backdrop.querySelectorAll(".mention-lead")
  if (leads.length === 0) return []
  const box = textarea.getBoundingClientRect()
  const out: PillWindow[] = []
  for (const lead of leads) {
    lines([...lead.getClientRects()]).forEach((r, i) => {
      const left = r.left + (i === 0 ? CARET_ROOM : 0)
      if (r.right - left <= 0 || r.bottom - r.top <= 0) return
      out.push({ x: left - box.left, y: r.top - box.top, w: r.right - left, h: r.bottom - r.top })
    })
  }
  return out
}

/** What the pill under a point stands for, for the hover of the textarea that covers it. */
export function pillTitleAt(backdrop: Element | null, x: number, y: number): string {
  if (!backdrop) return ""
  for (const chip of backdrop.querySelectorAll<HTMLElement>(".mention-chip")) {
    for (const r of chip.getClientRects()) {
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return chip.title
    }
  }
  return ""
}

const px = (n: number) => `${Math.round(n * 100) / 100}px`

/**
 * A mask that shows the whole box but the windows: one layer over everything
 * and one over each window, composited by exclusion, so what two layers
 * cover is cut out.
 */
export function windowMask(windows: PillWindow[]): { image: string; position: string; size: string } | undefined {
  if (windows.length === 0) return undefined
  const layer = "linear-gradient(#000, #000)"
  return {
    image: [layer, ...windows.map(() => layer)].join(", "),
    position: ["0 0", ...windows.map((w) => `${px(w.x)} ${px(w.y)}`)].join(", "),
    size: ["100% 100%", ...windows.map((w) => `${px(w.w)} ${px(w.h)}`)].join(", "),
  }
}

export function cutPillWindows(textarea: HTMLTextAreaElement, backdrop: HTMLElement) {
  const mask = windowMask(pillWindows(textarea, backdrop))
  const style = textarea.style
  if (!mask) {
    if (style.getPropertyValue("mask-image")) for (const property of PROPERTIES) style.removeProperty(property)
    return
  }
  style.setProperty("mask-image", mask.image)
  style.setProperty("mask-position", mask.position)
  style.setProperty("mask-size", mask.size)
  style.setProperty("mask-repeat", "no-repeat")
  style.setProperty("mask-composite", "exclude")
}
