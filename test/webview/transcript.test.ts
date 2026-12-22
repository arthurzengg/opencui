import { describe, it, expect } from "vitest"
import type { Outbound } from "../../webview/src/protocol"
import { emptyTranscript, reduceTranscript, type Transcript } from "../../webview/src/transcript"

// The host saves the conversation, and so stamps its date, whenever
// `messages` or `reviewHunks` comes back as another object (#864).
describe("a host message that changes nothing in the transcript", () => {
  const held: Transcript = {
    ...emptyTranscript,
    messages: [
      { id: "u1", role: "user", blocks: [{ type: "text", text: "hi" }] },
      { id: "a1", role: "assistant", blocks: [{ type: "text", text: "hello" }], pending: false },
    ],
  }
  const cases: Array<[string, Outbound]> = [
    ["an idle with no reply being written", { type: "sessionIdle" }],
    ["a delta for a reply it does not hold", { type: "textDelta", id: "a_gone", delta: "more" }],
    ["a restore of what it holds", { type: "restore", conversationID: "c1", messages: held.messages, reviewHunks: held.reviewHunks }],
  ]

  it.each(cases)("hands back the messages and review marks it was given: %s", (_name, msg) => {
    const next = reduceTranscript(held, msg)
    expect(next.messages).toBe(held.messages)
    expect(next.reviewHunks).toBe(held.reviewHunks)
  })
})
