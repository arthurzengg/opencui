import { describe, it, expect } from "vitest"
import { groupTurns } from "../../webview/src/App"
import { reducer, initialChatState, type Message } from "../../webview/src/hooks/useChatState"

const question: Message = { id: "u1", role: "user", blocks: [{ type: "text", text: "make the edits" }] }
const tokens = (input: number, output: number) => ({ input, output, reasoning: 0, cacheRead: 0, cacheWrite: 0 })

function runningStep() {
  return reducer({ ...initialChatState, busy: true, messages: [question] }, { type: "assistantStart", id: "a1" })
}

describe("the usage of a step that went on to run tools (#827)", () => {
  it("is kept on the step without ending it, and counts in what the turn cost", () => {
    const stepped = reducer(runningStep(), { type: "assistantUsage", id: "a1", usage: { cost: 0.03, tokens: tokens(2140, 84) } })
    expect(stepped.busy).toBe(true)
    expect(stepped.messages.find((m) => m.id === "a1")).toMatchObject({ pending: true, usage: { cost: 0.03 } })

    const replying = reducer(stepped, { type: "assistantStart", id: "a2" })
    const done = reducer(replying, { type: "assistantDone", id: "a2", usage: { cost: 0.01, tokens: tokens(3960, 46) } })
    const turn = groupTurns(done.messages)[0]!
    expect(turn.usage?.cost).toBeCloseTo(0.04)
    expect(turn.usage?.tokens).toMatchObject({ input: 6100, output: 130 })
  })

  it("is kept when it arrives after Stop, and makes no message of its own", () => {
    const stopping = reducer(runningStep(), { type: "aborted" })
    const late = reducer(stopping, { type: "assistantUsage", id: "a1", usage: { cost: 0.03 } })
    expect(late.messages.find((m) => m.id === "a1")).toMatchObject({ stopped: true, usage: { cost: 0.03 } })

    const unknown = reducer(late, { type: "assistantUsage", id: "a9", usage: { cost: 1 } })
    expect(unknown.messages.map((m) => m.id)).toEqual(["u1", "a1"])
  })
})
