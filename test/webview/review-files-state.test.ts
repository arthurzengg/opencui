import { describe, expect, it } from "vitest"
import { initialChatState, reducer } from "../../webview/src/hooks/useChatState"

describe("the host's files under review in webview state (#809)", () => {
  const files = [{ path: "src/a.ts", kind: "updated" as const, additions: 1, deletions: 2 }]

  it("takes the host's list as it is sent", () => {
    const state = reducer(initialChatState, { type: "reviewFiles", files, tracked: ["src/a.ts", "/ws/src/a.ts"] })
    expect(state.reviewFiles).toEqual(files)
    expect(state.reviewTracked).toEqual(["src/a.ts", "/ws/src/a.ts"])
  })

  // Another conversation's files must not show until the host sends this one's.
  it("drops the list when a conversation is restored", () => {
    const held = reducer(initialChatState, { type: "reviewFiles", files, tracked: ["src/a.ts"] })
    const restored = reducer(held, { type: "restore", conversationID: "conv_2", messages: [] })
    expect(restored.reviewFiles).toEqual([])
    expect(restored.reviewTracked).toEqual([])
  })
})
