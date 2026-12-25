import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"
import { AUTO_KEEP, autoKeep } from "../../src/review/auto-keep"

describe("the setting that keeps changes with no review (#872)", () => {
  type Set = { workspaceValue?: boolean; globalValue?: boolean }
  /** The settings as VS Code would answer them, the workspace's value over the user's. */
  const settings = (set: Set) =>
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(
      () => ({ get: (key: string) => (key === "review.autoKeep" ? (set.workspaceValue ?? set.globalValue) : undefined) }) as unknown as vscode.WorkspaceConfiguration,
    )

  afterEach(() => {
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => ({ get: vi.fn() }) as unknown as vscode.WorkspaceConfiguration)
  })

  it("is on only when set to true", () => {
    expect(autoKeep()).toBe(false)
    settings({ globalValue: false })
    expect(autoKeep()).toBe(false)
    settings({ globalValue: true })
    expect(autoKeep()).toBe(true)
  })

  it("is in the manifest under the name the code reads, off", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      contributes: { configuration: { properties: Record<string, { type: string; default: unknown }> } }
    }
    expect(manifest.contributes.configuration.properties[AUTO_KEEP]).toMatchObject({ type: "boolean", default: false })
  })
})
