import { describe, it, expect, afterEach, vi } from "vitest"
import { cutPillWindows, pillTitleAt, pillWindows, windowMask } from "../../webview/src/pill-windows"
import { touchedMentions } from "../../webview/src/mention-tokens"

afterEach(() => {
  document.body.innerHTML = ""
  vi.restoreAllMocks()
})

type Box = { left: number; top: number; width: number; height: number }

function rect({ left, top, width, height }: Box): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) } as DOMRect
}

/** jsdom lays nothing out: an element's boxes are whatever the test says they are. */
function place(element: Element, boxes: Box[]) {
  element.getClientRects = () => boxes.map(rect) as unknown as DOMRectList
  element.getBoundingClientRect = () => rect(boxes[0]!)
}

/** A textarea at (20, 100) and a backdrop holding one lead per list of boxes. */
function layers(leads: Box[][]) {
  const textarea = document.createElement("textarea")
  const backdrop = document.createElement("div")
  document.body.append(backdrop, textarea)
  place(textarea, [{ left: 20, top: 100, width: 354, height: 57 }])
  for (const boxes of leads) {
    const chip = document.createElement("span")
    chip.className = "mention-chip"
    const lead = document.createElement("span")
    lead.className = "mention-lead"
    chip.append(lead)
    backdrop.append(chip)
    place(lead, boxes)
  }
  return { textarea, backdrop }
}

describe("pillWindows", () => {
  // The `@` and the folder are boxes of their own on a line. Two windows side
  // by side would leave a seam of the textarea's own ink between them.
  it("cuts one window over a lead's `@` and folder, in the textarea's own coordinates", () => {
    const { textarea, backdrop } = layers([
      [
        { left: 220, top: 106, width: 11.86, height: 15 },
        { left: 231.86, top: 106, width: 30.4, height: 15 },
      ],
    ])
    expect(pillWindows(textarea, backdrop)).toEqual([{ x: 201, y: 6, w: expect.closeTo(41.26, 2), h: 15 }])
  })

  // The caret is drawn at the pill's left edge when it stands before the pill.
  it("leaves the first pixel of a pill to the textarea", () => {
    const { textarea, backdrop } = layers([[{ left: 87, top: 106, width: 11.86, height: 15 }]])
    const [window] = pillWindows(textarea, backdrop)
    expect(window!.x).toBe(68)
    expect(window!.w).toBeCloseTo(10.86, 2)
  })

  it("cuts a window on each line of a lead that wraps, the caret's pixel kept on the first only", () => {
    const { textarea, backdrop } = layers([
      [
        { left: 300, top: 106, width: 11.86, height: 15 },
        { left: 311.86, top: 106, width: 40, height: 15 },
        { left: 29, top: 121, width: 60, height: 15 },
      ],
    ])
    expect(pillWindows(textarea, backdrop)).toEqual([
      { x: 281, y: 6, w: expect.closeTo(50.86, 2), h: 15 },
      { x: 9, y: 21, w: 60, h: 15 },
    ])
  })

  it("cuts nothing when no pill has a lead", () => {
    const { textarea, backdrop } = layers([])
    expect(pillWindows(textarea, backdrop)).toEqual([])
  })
})

describe("windowMask", () => {
  it("is one layer over the whole box and one over each window", () => {
    expect(
      windowMask([
        { x: 68, y: 6, w: 10.859375, h: 15 },
        { x: 9, y: 21, w: 46.6, h: 15 },
      ]),
    ).toEqual({
      image: "linear-gradient(#000, #000), linear-gradient(#000, #000), linear-gradient(#000, #000)",
      position: "0 0, 68px 6px, 9px 21px",
      size: "100% 100%, 10.86px 15px, 46.6px 15px",
    })
  })

  it("is no mask at all without windows", () => {
    expect(windowMask([])).toBeUndefined()
  })
})

describe("cutPillWindows", () => {
  it("masks the textarea over its pills and takes the mask away with the last of them", () => {
    const { textarea, backdrop } = layers([[{ left: 87, top: 106, width: 11.86, height: 15 }]])
    cutPillWindows(textarea, backdrop)
    expect(textarea.style.getPropertyValue("mask-size")).toBe("100% 100%, 10.86px 15px")
    expect(textarea.style.getPropertyValue("mask-position")).toBe("0 0, 68px 6px")
    // Exclusion is what turns the layers over the windows into holes.
    expect(textarea.style.getPropertyValue("mask-composite")).toBe("exclude")
    expect(textarea.style.getPropertyValue("mask-repeat")).toBe("no-repeat")
    backdrop.innerHTML = ""
    cutPillWindows(textarea, backdrop)
    for (const property of ["mask-image", "mask-position", "mask-size", "mask-repeat", "mask-composite"]) {
      expect(textarea.style.getPropertyValue(property)).toBe("")
    }
  })
})

describe("pillTitleAt", () => {
  it("names the pill under a point and nothing beside it", () => {
    const { backdrop } = layers([[{ left: 87, top: 106, width: 11.86, height: 15 }]])
    const chip = backdrop.querySelector<HTMLElement>(".mention-chip")!
    chip.title = "src/chat/view.ts"
    place(chip, [{ left: 84, top: 106, width: 96, height: 15 }])
    expect(pillTitleAt(backdrop, 120, 112)).toBe("src/chat/view.ts")
    expect(pillTitleAt(backdrop, 200, 112)).toBe("")
    expect(pillTitleAt(backdrop, 120, 130)).toBe("")
    expect(pillTitleAt(null, 120, 112)).toBe("")
  })
})

describe("touchedMentions", () => {
  const text = "see @view.ts and @notes.pdf"
  const known = new Set(["view.ts", "notes.pdf"])

  it("is empty for a caret beside a mention, at either end", () => {
    expect(touchedMentions(text, known, 4, 4)).toEqual([])
    expect(touchedMentions(text, known, 12, 12)).toEqual([])
  })

  it("names the mention a caret is inside", () => {
    expect(touchedMentions(text, known, 5, 5)).toEqual([4])
    expect(touchedMentions(text, known, 20, 20)).toEqual([17])
  })

  it("names every mention a selection covers any part of", () => {
    expect(touchedMentions(text, known, 0, 5)).toEqual([4])
    expect(touchedMentions(text, known, 11, 18)).toEqual([4, 17])
    expect(touchedMentions(text, known, 0, 4)).toEqual([])
    expect(touchedMentions(text, known, 12, 17)).toEqual([])
  })
})
