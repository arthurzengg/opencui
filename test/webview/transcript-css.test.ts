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
  it("keeps composer edits from repainting the transcript", () => {
    expect(bodyOf(".messages")).toContain("contain: paint")
  })

  it("contains the composer's text layouts instead of invalidating the transcript", () => {
    // Native typing and the textarea's measured height stay inside the
    // textarea; the mirrored backdrop text stays inside the backdrop.
    expect(bodyOf(".promptbox textarea")).toContain("contain: layout size")
    expect(bodyOf(".promptbox-backdrop")).toContain("contain: layout size paint")
  })

  it("leaves transcript turns in normal flow", () => {
    expect(bodyOf(".turn")).not.toContain("content-visibility")
  })
})
