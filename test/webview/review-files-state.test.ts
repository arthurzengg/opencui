import { describe, expect, it } from "vitest"
import { initialChatState, reducer } from "../../webview/src/hooks/useChatState"

describe("the host's files under review in webview state (#809)", () => {
  const files = [{ path: "src/a.ts", kind: "updated" as const, additions: 1, deletions: 2 }]

  it("takes the host's list as it is sent", () => {
    const state = reducer(initialChatState, { type: "reviewFiles", files, tracked: ["src/a.ts", "/ws/src/a.ts"], undoWaits: true })
    expect(state.reviewFiles).toEqual(files)
    expect(state.reviewTracked).toEqual(["src/a.ts", "/ws/src/a.ts"])
    // A turn is running: Undo waits (#814).
    expect(state.reviewUndoWaits).toBe(true)
    expect(reducer(state, { type: "reviewFiles", files, tracked: [], undoWaits: false }).reviewUndoWaits).toBe(false)
  })

  // The setting is the window's (#872): the host says it once, and it holds
  // for every conversation shown after.
  it("takes the host's word that changes are kept with no review, and keeps it across a restore", () => {
    const kept = reducer(initialChatState, { type: "reviewFiles", files: [], tracked: [], undoWaits: false, autoKeep: true })
    expect(kept.reviewAutoKeep).toBe(true)
    expect(reducer(kept, { type: "restore", conversationID: "conv_2", messages: [] }).reviewAutoKeep).toBe(true)
    expect(reducer(kept, { type: "reviewFiles", files: [], tracked: [], undoWaits: false, autoKeep: false }).reviewAutoKeep).toBe(false)
  })

  // Another conversation's files must not show until the host sends this one's.
  it("drops the list when a conversation is restored", () => {
    const held = reducer(initialChatState, { type: "reviewFiles", files, tracked: ["src/a.ts"], undoWaits: false })
    const restored = reducer(held, { type: "restore", conversationID: "conv_2", messages: [] })
    expect(restored.reviewFiles).toEqual([])
    expect(restored.reviewTracked).toEqual([])
  })
})
