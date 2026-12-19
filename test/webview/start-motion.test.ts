import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { handOff } from "../../webview/src/start-motion"

interface Started {
  target: Element
  cancelled: boolean
  finish(): void
}

let started: Started[]
let mark: HTMLElement
let input: HTMLElement
let textarea: HTMLTextAreaElement

const REST_EDGE = "rgb(1, 2, 3)"
const inTheAir = () => document.querySelectorAll(".start-flight")
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const untouched = () => textarea.style.caretColor === "" && input.style.borderColor === "" && !mark.classList.contains("is-handing")

beforeEach(() => {
  document.head.innerHTML = `<style>.promptbox-input { border-color: ${REST_EDGE}; } .promptbox-input:focus-within { border-color: rgb(9, 9, 9); }</style>`
  document.body.innerHTML = `
    <div class="promptbox--top"><div class="promptbox-input"><textarea></textarea></div></div>
    <span class="start-mark-hit"><svg><rect class="start-mark-block"></rect></svg></span>`
  mark = document.querySelector(".start-mark-hit")!
  input = document.querySelector(".promptbox-input")!
  textarea = document.querySelector("textarea")!
  // jsdom has no Web Animations. Each one started here ends when a test says so.
  started = []
  Element.prototype.animate = function (this: Element) {
    let resolve!: () => void
    let reject!: (reason: unknown) => void
    const finished = new Promise<void>((res, rej) => {
      resolve = res
      reject = rej
    })
    finished.catch(() => undefined)
    const animation = {
      target: this,
      cancelled: false,
      finished,
      finish: () => resolve(),
      cancel() {
        animation.cancelled = true
        reject(new DOMException("cancelled", "AbortError"))
      },
    }
    started.push(animation)
    return animation as unknown as Animation
  }
})

afterEach(() => {
  delete (Element.prototype as { animate?: unknown }).animate
  document.head.innerHTML = ""
  document.body.innerHTML = ""
  vi.unstubAllGlobals()
})

// #860: a click on the start page's mark puts the cursor in the composer, and
// the mark's block carries it there. Whatever holds the composer during the
// flight (a hidden caret, a held edge) must be gone however the flight ends.
describe("the block's flight from the start page's mark to the composer", () => {
  it("gives the composer the cursor at once, and holds its caret and its edge until the block lands", () => {
    handOff(mark, textarea)
    expect(document.activeElement).toBe(textarea)
    expect(textarea.style.caretColor).toBe("transparent")
    expect(input.style.borderColor).toBe(REST_EDGE)
    expect(mark.classList.contains("is-handing")).toBe(true)
    expect(inTheAir()).toHaveLength(1)
  })

  it("lands with nothing left on the composer", async () => {
    handOff(mark, textarea)
    started[1]!.finish()
    await settle()
    expect(untouched()).toBe(true)
    // The edge lights now, and a caret stands where the composer draws its
    // own until that one has come round in its blink.
    expect(started.filter((a) => a.target === input)).toHaveLength(1)
    expect(inTheAir()).toHaveLength(1)
    started.at(-1)!.finish()
    await settle()
    expect(inTheAir()).toHaveLength(0)
  })

  it.each(["input", "blur"])("ends on %s mid-flight", (how) => {
    handOff(mark, textarea)
    if (how === "blur") textarea.blur()
    else textarea.dispatchEvent(new Event("input", { bubbles: true }))
    expect(untouched()).toBe(true)
    expect(inTheAir()).toHaveLength(0)
    expect(started).toHaveLength(2)
    expect(started.every((a) => a.cancelled)).toBe(true)
  })

  // The flight's end is heard a moment after it happens. A key in that moment
  // has ended the flight already.
  it("does not land after a key that came as the block arrived", async () => {
    handOff(mark, textarea)
    started[1]!.finish()
    textarea.dispatchEvent(new Event("input", { bubbles: true }))
    await settle()
    expect(started).toHaveLength(2)
    expect(inTheAir()).toHaveLength(0)
  })

  it.each(["input", "blur"])("takes the landed caret away on %s", async (how) => {
    handOff(mark, textarea)
    started[1]!.finish()
    await settle()
    expect(inTheAir()).toHaveLength(1)
    if (how === "blur") textarea.blur()
    else textarea.dispatchEvent(new Event("input", { bubbles: true }))
    expect(inTheAir()).toHaveLength(0)
  })

  it("does not land on a composer that a newly opened conversation took away", async () => {
    handOff(mark, textarea)
    document.querySelector(".promptbox--top")!.remove()
    started[1]!.finish()
    await settle()
    expect(started).toHaveLength(2)
    expect(inTheAir()).toHaveLength(0)
  })

  it("only moves the cursor where motion is not welcome", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce") }))
    handOff(mark, textarea)
    expect(document.activeElement).toBe(textarea)
    expect(started).toHaveLength(0)
    expect(untouched()).toBe(true)
  })

  it("leaves a composer that already has the cursor alone", () => {
    textarea.focus()
    handOff(mark, textarea)
    expect(started).toHaveLength(0)
    expect(untouched()).toBe(true)
  })
})
