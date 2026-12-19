/**
 * The start page's one gesture (#860): a click on the mark puts the cursor in
 * the composer, and the mark's block is what carries it there. A press in the
 * composer itself sends the block the same way.
 */

const FLIGHT_MS = 400
// One easing for each axis, so the path bends: it leaves to the left and
// arrives moving straight up, along the caret's own line.
const DRIFT = "cubic-bezier(0.2, 0.6, 0.2, 1)"
const RISE = "cubic-bezier(0.35, 0.15, 0.25, 1)"

interface Box {
  left: number
  top: number
  width: number
  height: number
}

/**
 * Where an empty textarea draws its caret: at the corner of its content box,
 * one pixel wide and as tall as a line of its font, which is measured because
 * the composer's line height is `normal`.
 */
export function caretBox(textarea: HTMLTextAreaElement): Box {
  const rect = textarea.getBoundingClientRect()
  const style = getComputedStyle(textarea)
  const probe = document.createElement("span")
  probe.textContent = "x"
  probe.style.cssText = `position:fixed;visibility:hidden;white-space:pre;font:${style.font};line-height:${style.lineHeight}`
  document.body.appendChild(probe)
  const line = probe.getBoundingClientRect().height
  probe.remove()
  return {
    left: Math.round(rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft)),
    top: Math.round(rect.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop)),
    width: 1,
    height: Math.floor(line),
  }
}

/** Something drawn over the panel for a moment, where a box is on screen. */
function layer(box: Box, css: string): HTMLDivElement {
  const el = document.createElement("div")
  el.className = "start-flight"
  el.style.cssText = `position:fixed;z-index:2147483000;pointer-events:none;left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px;${css}`
  return el
}

/**
 * Puts the cursor in the composer. The block leaves the mark, narrows into a
 * caret on the way and lands where the composer draws its own, and the
 * composer's edge lights when it lands, not when it leaves. The composer has
 * the cursor from the first frame, so a key pressed mid-flight is typed; it
 * also ends the flight, as losing the cursor does. However it ends, nothing
 * is left on the composer.
 */
export function handOff(mark: Element, textarea: HTMLTextAreaElement): void {
  if (document.activeElement === textarea) return
  const block = mark.querySelector(".start-mark-block")
  const input = textarea.closest<HTMLElement>(".promptbox-input")
  const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
  if (!block || !input || still || typeof block.animate !== "function") {
    textarea.focus({ preventScroll: true })
    return
  }

  // Read before the cursor moves: all of these change with it.
  const from = block.getBoundingClientRect()
  const { fill, opacity } = getComputedStyle(block)
  const restEdge = getComputedStyle(input).borderColor

  textarea.focus({ preventScroll: true })
  if (document.activeElement !== textarea) return
  const to = caretBox(textarea)
  input.style.borderColor = restEdge
  textarea.style.caretColor = "transparent"
  mark.classList.add("is-handing")

  const carrier = layer({ left: from.left, top: from.top, width: from.width, height: from.height }, "")
  const flyer = document.createElement("div")
  flyer.style.cssText = `width:100%;height:100%;transform-origin:0 0;border-radius:${(from.width * 0.2).toFixed(2)}px;background:${fill};opacity:${opacity}`
  carrier.appendChild(flyer)
  document.body.appendChild(carrier)
  const drift = carrier.animate([{ transform: "translateX(0)" }, { transform: `translateX(${to.left - from.left}px)` }], { duration: FLIGHT_MS, easing: DRIFT, fill: "forwards" })
  const flight = flyer.animate(
    [
      { transform: "translateY(0) scale(1, 1)", opacity },
      { transform: `translateY(${to.top - from.top}px) scale(${to.width / (from.width || 1)}, ${to.height / (from.height || 1)})`, opacity: 1 },
    ],
    { duration: FLIGHT_MS, easing: RISE, fill: "forwards" },
  )

  let over = false
  const end = (landed: boolean) => {
    if (over) return
    over = true
    textarea.removeEventListener("input", cut)
    textarea.removeEventListener("blur", cut)
    drift.cancel()
    flight.cancel()
    carrier.remove()
    mark.classList.remove("is-handing")
    textarea.style.caretColor = ""
    input.style.borderColor = ""
    // A conversation opened mid-flight takes this composer away.
    if (!landed || !textarea.isConnected) return
    input.animate([{ borderColor: restEdge, offset: 0 }], { duration: 200, easing: "ease-out" })
    // The composer's own caret may be in the dark half of its blink. This one
    // stands where it draws until it has come round.
    const caret = layer(to, `background:${getComputedStyle(textarea).caretColor}`)
    document.body.appendChild(caret)
    const hold = caret.animate([{ opacity: 1 }, { opacity: 1, offset: 0.6 }, { opacity: 0 }], { duration: 520, easing: "ease-in" })
    const clear = () => {
      textarea.removeEventListener("input", clear)
      textarea.removeEventListener("blur", clear)
      hold.cancel()
      caret.remove()
    }
    textarea.addEventListener("input", clear)
    textarea.addEventListener("blur", clear)
    void hold.finished.then(clear, () => undefined)
  }
  const cut = () => end(false)
  textarea.addEventListener("input", cut)
  textarea.addEventListener("blur", cut)
  void flight.finished.then(
    () => end(true),
    () => undefined,
  )
}
