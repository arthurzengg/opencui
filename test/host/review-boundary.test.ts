import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

const SRC = path.resolve(__dirname, "../../src")

function imports(file: string): string[] {
  return [...readFileSync(file, "utf8").matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]!)
}

function sources(folder: string): string[] {
  return readdirSync(path.join(SRC, folder))
    .filter((name) => name.endsWith(".ts"))
    .map((name) => path.join(folder, name))
}

// Until #866 the review's before-copies, timers and editors were fields of
// ChatView, and every change to one meant reading the other.
describe("the review stays behind its controller", () => {
  it("the chat imports no review module but the controller", () => {
    const reached = sources("chat").flatMap((file) =>
      imports(path.join(SRC, file))
        .filter((from) => from.startsWith("../review/") && from !== "../review/controller")
        .map((from) => `${file} -> ${from}`),
    )
    expect(reached).toEqual([])
  })

  it("the controller is the only review module that knows the chat", () => {
    const reached = sources("review")
      .filter((file) => file !== path.join("review", "controller.ts"))
      .flatMap((file) =>
        imports(path.join(SRC, file))
          .filter((from) => /^\.\.\/(chat\/|protocol$|server$)|^\.\.\/\.\.\/webview\//.test(from))
          .map((from) => `${file} -> ${from}`),
      )
    expect(reached).toEqual([])
  })
})
