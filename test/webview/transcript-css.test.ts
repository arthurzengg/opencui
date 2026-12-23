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

describe("transcript isolation", () => {
  // Offscreen turns in a long transcript otherwise make every composer
  // keystroke lay out and paint the whole conversation.
  it("skips offscreen turns while keeping an intrinsic height", () => {
    const turn = bodyOf(".turn")
    expect(turn).toContain("content-visibility: auto")
    expect(turn).toMatch(/contain-intrinsic-size:\s*auto\s+\d+px/)
  })

  it("keeps composer edits from repainting the transcript", () => {
    expect(bodyOf(".messages")).toContain("contain: paint")
  })
})
