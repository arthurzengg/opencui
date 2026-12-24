import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

const css = readFileSync(path.resolve(__dirname, "../../webview/src/styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")

/** Declarations of every rule whose selector list names `selector` exactly. */
function declarations(selector: string): string {
  const bodies: string[] = []
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1]!.split(",").map((s) => s.trim())
    if (selectors.includes(selector)) bodies.push(match[2]!)
  }
  if (bodies.length === 0) throw new Error(`rule not found: ${selector}`)
  return bodies.join("\n")
}

const SURFACES = [".promptbox-backdrop .mention-chip", ".msg.role-user .user-text .mention-chip"]

/** How far a pill's box reaches out of its text on each side: padding that the margin gives back. */
function reach(pill: string): number {
  const padding = /(?:^|[\s;])padding:\s*0 ([\d.]+)px;/.exec(pill)
  const margin = /(?:^|[\s;])margin:\s*0 -([\d.]+)px;/.exec(pill)
  if (!padding || !margin) throw new Error("a pill needs a padding and the margin that gives it back")
  expect(margin[1]).toBe(padding[1])
  return Number(padding[1])
}

describe("mention pills (#841)", () => {
  // The composer's textarea holds a pill as the plain text `@name`, and the
  // layer that paints the pill behind it must wrap exactly as that text does.
  // A sent message takes the same rule, or opening it for editing re-wraps it.
  it("takes exactly the room of its text, in the composer and in a sent message", () => {
    for (const surface of SURFACES) {
      const pill = declarations(surface)
      expect(reach(pill)).toBeGreaterThan(0)
      // Nothing that would move a glyph: a border has width, a font has metrics.
      expect(pill).not.toMatch(/(^|[\s;])(border(?!-radius)[a-z-]*|font[a-z-]*|letter-spacing|word-spacing|display)\s*:/)
    }
  })

  // The box and the gap to the next word share one word space, about 3.6px
  // in the panel's font. A wash must reach less than half of it: at 3px two
  // pills in a row overlapped (#852).
  it("leaves room between a pill and the words beside it", () => {
    for (const surface of SURFACES) {
      expect(reach(declarations(surface))).toBe(1.5)
      for (const theme of ["body.vscode-high-contrast", "body.vscode-high-contrast-light"]) {
        // An outline is drawn inside its box and takes a pixel of it. Two in
        // a row share an edge.
        expect(reach(declarations(`${theme} ${surface}`))).toBe(2)
      }
    }
    expect(declarations(".mention-at > .codicon")).toMatch(/left:\s*calc\(50% - 0\.75px\);/)
  })

  it("draws the icon in the box of the `@`, which stays in the text", () => {
    expect(declarations(".mention-at > .codicon")).toMatch(/position:\s*absolute;/)
    expect(declarations(".mention-at")).not.toMatch(/\b(display|width|font-size|padding|margin)\s*:/)
  })

  // The textarea paints the text. The layer behind paints only what shows
  // through the windows cut in it: a pill's icon and folder. Text painted in
  // both would double under an IME's highlight and thicken everywhere else.
  it("leaves the composer's text to the textarea", () => {
    expect(declarations(".promptbox-backdrop")).toMatch(/color:\s*transparent;/)
    expect(css).not.toMatch(/-webkit-text-fill-color:\s*transparent;[^}]*\}\s*\.promptbox textarea/)
    expect(declarations(".promptbox textarea")).not.toContain("text-fill-color")
  })

  // A wash of the text colour marks nothing where every surface is told by its border.
  it("is an outline in the theme's border under high contrast", () => {
    for (const theme of ["body.vscode-high-contrast", "body.vscode-high-contrast-light"]) {
      for (const surface of SURFACES) {
        const pill = declarations(`${theme} ${surface}`)
        expect(pill).toMatch(/background:\s*transparent;/)
        expect(pill).toMatch(/box-shadow:\s*inset 0 0 0 1px var\(--hairline\);/)
      }
      expect(declarations(`${theme} .mention-dir`)).toMatch(/color:\s*var\(--vscode-foreground\);/)
    }
  })
})
