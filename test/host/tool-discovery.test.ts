import { describe, it, expect } from "vitest"
import { expectedToolFamilies } from "../../src/opencode/tool-discovery"

describe("expectedToolFamilies", () => {
  it("isolated mode → built-in families only", () => {
    expect(expectedToolFamilies("isolated")).toEqual(["opencode", "shell", "lsp"])
  })

  it("user mode → built-in + omo + semantic", () => {
    expect(expectedToolFamilies("user")).toEqual([
      "opencode",
      "shell",
      "lsp",
      "omo",
      "semantic",
    ])
  })
})
