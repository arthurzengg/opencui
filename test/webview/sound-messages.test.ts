import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import { useChatState } from "../../webview/src/hooks/useChatState"
import { playSounds, readySounds } from "../../webview/src/sounds"
import { vscode } from "../../webview/src/vscode"
import { post } from "./host-messages"

vi.mock("../../webview/src/sounds", () => ({ playSounds: vi.fn(async () => true), readySounds: vi.fn() }))

afterEach(() => {
  cleanup()
  vi.mocked(playSounds).mockReset().mockResolvedValue(true)
  vi.mocked(readySounds).mockReset()
  vi.restoreAllMocks()
})

describe("a sound the host asks for (#874)", () => {
  it("is played as asked", async () => {
    renderHook(() => useChatState())
    await post({ type: "sound", sounds: ["permission"], volume: 0.4 })
    expect(vi.mocked(playSounds).mock.calls).toEqual([[["permission"], 0.4]])
  })

  // The queued prompt is sent the moment the turn ends: opencode goes on.
  it("is left out for a finished turn that a queued prompt follows, and for that alone", async () => {
    const { result } = renderHook(() => useChatState())
    act(() => result.current.queueMessage("and then this"))
    await post({ type: "sound", sounds: ["done"], volume: 0.5 })
    expect(playSounds).not.toHaveBeenCalled()
    await post({ type: "sound", sounds: ["failed"], volume: 0.5 })
    expect(vi.mocked(playSounds).mock.calls).toEqual([[["failed"], 0.5]])
    // A test is the user asking to hear them.
    await post({ type: "sound", sounds: ["permission", "question", "done", "failed"], volume: 0.5, test: true })
    expect(vi.mocked(playSounds).mock.calls.at(-1)).toEqual([["permission", "question", "done", "failed"], 0.5])
  })

  // The audio must have started before the first sound is due.
  it("has the audio made ready while the host says the sounds are on", async () => {
    renderHook(() => useChatState())
    await post({ type: "soundsEnabled", enabled: true })
    await post({ type: "soundsEnabled", enabled: false })
    expect(vi.mocked(readySounds).mock.calls).toEqual([[true], [false]])
  })

  it("tells the host when a test could not play, and says nothing for any other sound", async () => {
    const posted = vi.spyOn(vscode, "post")
    vi.mocked(playSounds).mockResolvedValue(false)
    renderHook(() => useChatState())
    const blocked = () => posted.mock.calls.filter(([msg]) => msg.type === "soundBlocked").length
    await post({ type: "sound", sounds: ["done"], volume: 0.5 })
    expect(blocked()).toBe(0)
    await post({ type: "sound", sounds: ["done"], volume: 0.5, test: true })
    expect(blocked()).toBe(1)
  })
})
