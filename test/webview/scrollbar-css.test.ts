import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

const css = readFileSync(path.resolve(__dirname, "../../webview/src/styles.css"), "utf8")
const plain = css.replace(/\/\*[\s\S]*?\*\//g, "")

function bodyOf(selector: string): string {
  return [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selectors]) => selectors.split(",").some((name) => name.trim() === selector))
    .map(([, , body]) => body)
    .join("\n")
}

describe("transcript scrollbar", () => {
  // scrollbar-color is inherited. Transitioning it while .messages:hover changes
  // it recalc'd style for every message and code block on each frame, stalling
  // pointer movement and clicks in long conversations (#856).
  it("does not transition scrollbar-color on the transcript scroller", () => {
    expect(bodyOf(".messages")).toContain("transition: none")
    expect(bodyOf(".messages")).not.toContain("transition: scrollbar-color")
  })

  // Pinning children stops the inherited change on .messages:hover from
  // propagating into every turn and code block.
  it("pins the transcript children's scrollbar-color", () => {
    expect(bodyOf(".messages > *")).toMatch(
      /scrollbar-color:\s*var\(--vscode-scrollbarSlider-background, var\(--color-scrollbar-thumb\)\) transparent/,
    )
  })
})
