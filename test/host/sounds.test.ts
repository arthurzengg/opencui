import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"
import { SOUND_NAMES, Sounds, TEST_SOUNDS, soundVolume, turnFailed } from "../../src/chat/sounds"
import type { ChatMessage, Outbound } from "../../src/protocol"

describe("whether a sound is due (#874)", () => {
  const settings = (set: Record<string, unknown>) =>
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => ({ get: (key: string) => set[key] }) as unknown as vscode.WorkspaceConfiguration)

  afterEach(() => {
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => ({ get: vi.fn() }) as unknown as vscode.WorkspaceConfiguration)
    vi.mocked(vscode.window.showInformationMessage).mockClear()
  })

  it("is off until turned on, and then at half volume", () => {
    expect(soundVolume("done", false)).toBeUndefined()
    settings({ "sounds.enabled": false })
    expect(soundVolume("done", false)).toBeUndefined()
    settings({ "sounds.enabled": true })
    expect(SOUND_NAMES.map((name) => soundVolume(name, false))).toEqual([0.5, 0.5, 0.5, 0.5])
  })

  it("leaves out an event whose own switch is off", () => {
    settings({ "sounds.enabled": true, "sounds.events.done": false })
    expect(SOUND_NAMES.map((name) => soundVolume(name, false))).toEqual([0.5, 0.5, undefined, 0.5])
  })

  it("can be kept for when the user is away from the panel", () => {
    settings({ "sounds.enabled": true, "sounds.when": "away" })
    expect(soundVolume("permission", false)).toBeUndefined()
    expect(soundVolume("permission", true)).toBe(0.5)
  })

  it("takes the volume from 0 to 100, and half for anything that is no number", () => {
    const at = (volume: unknown) => {
      settings({ "sounds.enabled": true, "sounds.volume": volume })
      return soundVolume("done", false)
    }
    expect([0, 20, 100, 250, -3, "loud"].map(at)).toEqual([0, 0.2, 1, 1, 0, 0.5])
  })

  // "Aborted" is how a reply the server cut short at a Stop reads.
  it("takes a turn for failed when its last reply carries an error the user did not cause", () => {
    const reply = (over: Partial<ChatMessage>) => ({ id: "a1", role: "assistant", blocks: [], ...over }) as ChatMessage
    expect(turnFailed(reply({ error: "rate limit exceeded" }))).toBe(true)
    expect(turnFailed(reply({}))).toBe(false)
    expect(turnFailed(reply({ error: "Aborted" }))).toBe(false)
    expect(turnFailed(reply({ error: "rate limit exceeded", stopped: true }))).toBe(false)
    expect(turnFailed(undefined)).toBe(false)
  })

  it("tests every sound at the set volume whatever else is set, and says so where no panel can play them", () => {
    settings({ "sounds.volume": 80 })
    const posted: Outbound[] = []
    let panel = true
    const sounds = new Sounds({ post: (msg) => posted.push(msg), canPlay: () => panel, away: () => false })
    sounds.test()
    expect(posted).toEqual([{ type: "sound", sounds: ["permission", "question", "done", "failed"], volume: 0.8, test: true }])
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalled()

    panel = false
    sounds.test()
    expect(posted).toHaveLength(1)
    expect(vi.mocked(vscode.window.showInformationMessage).mock.calls[0]![0]).toMatch(/^Click once in the OpenCode Panel, then run the test again\./)
  })

  it("tells the panel whether the sounds are on", () => {
    const posted: Outbound[] = []
    const sounds = new Sounds({ post: (msg) => posted.push(msg), canPlay: () => true, away: () => false })
    sounds.announce()
    settings({ "sounds.enabled": true })
    sounds.announce()
    expect(posted).toEqual([{ type: "soundsEnabled", enabled: false }, { type: "soundsEnabled", enabled: true }])
  })

  it("is in the manifest under the names and defaults the code reads", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      contributes: { configuration: { properties: Record<string, { type: string; default: unknown; enum?: string[] }> }; commands: Array<{ command: string; title: string }> }
    }
    const { properties } = manifest.contributes.configuration
    expect(properties["opencui.sounds.enabled"]).toMatchObject({ type: "boolean", default: false })
    expect(properties["opencui.sounds.when"]).toMatchObject({ enum: ["always", "away"], default: "always" })
    expect(properties["opencui.sounds.volume"]).toMatchObject({ type: "number", default: 50 })
    for (const name of SOUND_NAMES) expect(properties[`opencui.sounds.events.${name}`]).toMatchObject({ type: "boolean", default: true })
    // The Settings editor lists an extension's settings by name: these names
    // put the one switch first and the four events right under it.
    const listed = Object.keys(properties).filter((key) => key.startsWith("opencui.sounds.")).sort()
    expect(listed[0]).toBe("opencui.sounds.enabled")
    expect(listed.slice(1, 5).every((key) => key.startsWith("opencui.sounds.events."))).toBe(true)
    expect(manifest.contributes.commands.find((entry) => entry.command === TEST_SOUNDS)?.title).toBe("Test Notification Sounds")
  })
})
