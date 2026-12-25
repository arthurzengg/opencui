import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"
import { AUTO_KEEP, AUTO_KEEP_OFF, AUTO_KEEP_ON, autoKeep, setAutoKeep } from "../../src/review/auto-keep"

describe("the setting that keeps changes with no review (#872)", () => {
  type Set = { workspaceValue?: boolean; globalValue?: boolean }
  const update = vi.fn(async () => {})
  /** The settings as VS Code would answer them, the workspace's value over the user's. */
  const settings = (set: Set) =>
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(
      () => ({ get: (key: string) => (key === "review.autoKeep" ? (set.workspaceValue ?? set.globalValue) : undefined), inspect: () => set, update }) as unknown as vscode.WorkspaceConfiguration,
    )

  afterEach(() => {
    update.mockClear()
    vi.mocked(vscode.window.setStatusBarMessage).mockClear()
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => ({ get: vi.fn() }) as unknown as vscode.WorkspaceConfiguration)
  })

  it("is on only when set to true", () => {
    expect(autoKeep()).toBe(false)
    settings({ globalValue: false })
    expect(autoKeep()).toBe(false)
    settings({ globalValue: true })
    expect(autoKeep()).toBe(true)
  })

  it("is flipped for the user, and says so in the status bar", async () => {
    settings({})
    await setAutoKeep(true)
    expect(update.mock.calls).toEqual([["review.autoKeep", true, vscode.ConfigurationTarget.Global]])
    expect(vi.mocked(vscode.window.setStatusBarMessage).mock.calls).toEqual([["OpenCode Panel: Auto keep is on, changes are kept without a review.", 4000]])
    await setAutoKeep(false)
    expect(update.mock.calls.at(-1)).toEqual(["review.autoKeep", false, vscode.ConfigurationTarget.Global])
    expect(vi.mocked(vscode.window.setStatusBarMessage).mock.calls.at(-1)).toEqual(["OpenCode Panel: Auto keep is off, the review starts with your next prompt.", 4000])
  })

  // Written for the user there, the workspace's own value would go on winning
  // and the command would change nothing.
  it("is flipped in the workspace where the workspace sets it", async () => {
    settings({ workspaceValue: true, globalValue: false })
    await setAutoKeep(false)
    expect(update.mock.calls).toEqual([["review.autoKeep", false, vscode.ConfigurationTarget.Workspace]])
  })

  it("is in the manifest under the names the code reads, off, with one command offered at a time", () => {
    type Entry = { command: string; when?: string }
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      contributes: { configuration: { properties: Record<string, { type: string; default: unknown }> }; commands: Array<{ command: string; title: string }>; menus: Record<string, Entry[]> }
    }
    const { configuration, commands, menus } = manifest.contributes
    expect(configuration.properties[AUTO_KEEP]).toMatchObject({ type: "boolean", default: false })
    expect(commands.filter((entry) => [AUTO_KEEP_ON, AUTO_KEEP_OFF].includes(entry.command)).map((entry) => [entry.command, entry.title])).toEqual([
      [AUTO_KEEP_ON, "Turn On Auto Keep"],
      [AUTO_KEEP_OFF, "Turn Off Auto Keep"],
    ])
    // A command cannot carry a tick, so the one that would change nothing is left out.
    expect(menus.commandPalette!.filter((entry) => [AUTO_KEEP_ON, AUTO_KEEP_OFF].includes(entry.command)).map((entry) => [entry.command, entry.when])).toEqual([
      [AUTO_KEEP_ON, `!config.${AUTO_KEEP}`],
      [AUTO_KEEP_OFF, `config.${AUTO_KEEP}`],
    ])
  })
})
