import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

const css = readFileSync(path.resolve(__dirname, "../../webview/src/styles.css"), "utf8")
const PLAIN = css.replace(/\/\*[\s\S]*?\*\//g, "")
const FALLBACK_GUARD = "@supports not selector(::-webkit-scrollbar)"

/** Remove Firefox fallback blocks, leaving the rules Chromium applies. */
function withoutWebkitFallback(source: string): string {
  let out = ""
  let i = 0
  while (i < source.length) {
    const start = source.indexOf(FALLBACK_GUARD, i)
    if (start < 0) return out + source.slice(i)
    out += source.slice(i, start)
    let depth = 0
    let j = source.indexOf("{", start)
    for (; j < source.length; j++) {
      if (source[j] === "{") depth++
      if (source[j] === "}") {
        depth--
        if (depth === 0) {
          j++
          break
        }
      }
    }
    i = j
  }
  return out
}

describe("scrollbar styling", () => {
  const chromium = withoutWebkitFallback(PLAIN)

  // scrollbar-color is inherited. Changing it on :hover/:focus-within of a
  // transcript scroller recalc'd style for every message and code block on
  // each transition frame, stalling hover/click in a long conversation.
  it("never switches scrollbar-color on hover or focus in Chromium", () => {
    const rules = [...chromium.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    const inheritedHover = rules.filter(
      ([, selectors, body]) =>
        /scrollbar-color\s*:/.test(body) && /(?::hover|:focus-within|:focus)(?![-\w])/.test(selectors),
    )
    expect(inheritedHover.map(([, selectors]) => selectors.trim())).toEqual([])
    expect(chromium).not.toContain("transition: scrollbar-color")
  })

  it("keeps the transcript and other content scrollers on pseudo-element styling", () => {
    for (const scroller of [
      ".messages",
      ".msg.role-user .user-text",
      ".promptbox textarea",
      ".mention-popover",
      ".model-picker-list",
      ".history-list",
      ".question",
      ".review-files",
    ]) {
      const rule = [...chromium.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(([, selectors]) =>
        selectors.split(",").some((name) => name.trim() === scroller),
      )
      expect(rule?.[2] ?? "", scroller).not.toContain("scrollbar-color")
      expect(chromium, scroller).toContain(`${scroller}::-webkit-scrollbar`)
    }
  })
})
