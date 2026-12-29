import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { mapMessages } from "../../src/backend/v2/map"
import { catchUp } from "../../src/chat/catch-up"
import type { ServerMessageItem } from "../../src/chat/import-session"
import { createSessionStreamState, resumeStreamState, subscribeSession } from "../../src/chat/stream"
import type { Backend } from "../../src/server"

// A reply that was being written when a listener joined, as a 1.18.30 and a
// 2.6.7 server listed it at that moment and as the listener then heard it to
// its end (`heard`, through the adapter). `mixed` is a 2.x reply whose
// thinking the server closes only after the answer has begun.
type Heard = Array<{ type: string; properties: Record<string, any> }>
const recorded = JSON.parse(readFileSync(new URL("./recorded/resume-turn.json", import.meta.url), "utf8"))
const v2Listed = (name: "midStream" | "mixed") =>
  mapMessages(recorded.v2[name].sessionID, "/ws", [...recorded.v2[name].log].reverse()) as unknown as ServerMessageItem[]
const listedText = (items: ServerMessageItem[]) => items.at(-1)!.parts!.find((p) => p.type === "text")!.text!
const closingText = (heard: Heard) => heard.findLast((e) => e.type === "message.part.updated" && e.properties.part.type === "text")!.properties.part.text as string

/**
 * A router that goes on from what was listed, played what the listener
 * heard. `early` is what reaches it between the stream's opening and the
 * transcript being read.
 */
async function resume(sessionID: string, listed: ServerMessageItem[], heard: Heard, early: Heard = []) {
  const written: Array<{ kind: "text" | "reasoning"; delta: string; closed: boolean }> = []
  const state = createSessionStreamState(sessionID)
  if (early.length === 0) resumeStreamState(state, catchUp([], listed, "/ws", true).resumed)
  let closed = false
  const events = async (signal: AbortSignal) =>
    (async function* () {
      for (const event of early) yield { payload: event }
      if (early.length > 0) {
        // Let the router take them before the transcript is read.
        await new Promise((r) => setTimeout(r, 20))
        written.length = 0
        resumeStreamState(state, catchUp([], listed, "/ws", true).resumed)
      }
      for (const event of heard) {
        closed ||= event.type === "message.part.updated" && event.properties.part.type === "text"
        yield { payload: event }
      }
      await new Promise<void>((done) => signal.addEventListener("abort", () => done()))
    })()
  const idle = new Promise<void>((done) => {
    const subscription = subscribeSession(
      { api: { events } } as unknown as Backend,
      sessionID,
      {
        onTextDelta: (_id, delta) => written.push({ kind: "text", delta, closed }),
        onReasoningDelta: (_id, delta) => written.push({ kind: "reasoning", delta, closed }),
        onSessionIdle: () => {
          subscription.abort()
          done()
        },
      },
      { watchdogMs: 10_000, state },
    )
  })
  await idle
  return written
}

describe("a stream opened again on a reply still being written (#884)", () => {
  it("writes a 1.x reply's text once, whole, when the part closes", async () => {
    const { listed, heard } = recorded.v1.midStream as { listed: ServerMessageItem[]; heard: Heard }
    const sessionID = heard.find((e) => e.properties.part)!.properties.part.sessionID
    expect(listedText(listed)).toBe("")
    const written = await resume(sessionID, listed, heard)
    // Its increments start in the middle of the part: none of them is written.
    expect(written).toEqual([{ kind: "text", delta: closingText(heard), closed: true }])
  })

  // The listing is read a moment after the stream is open. A part the
  // router saw open in that moment is listed empty all the same, and the
  // reply is set to the listing: its closing update has to bring all of it.
  it("writes a part whole that opened just before the transcript was read", async () => {
    const { listed, heard } = recorded.v1.midStream as { listed: ServerMessageItem[]; heard: Heard }
    const part = listed.at(-1)!.parts!.find((p) => p.type === "text")!
    const sessionID = heard.find((e) => e.properties.part)!.properties.part.sessionID
    // The part's opening is the event that carries it as it is listed.
    const opening = { type: "message.part.updated", properties: { part: { ...part, sessionID, messageID: listed.at(-1)!.info!.id } } }
    const written = await resume(sessionID, listed, heard.slice(2), [opening, ...heard.slice(0, 2)])
    expect(written).toEqual([{ kind: "text", delta: closingText(heard), closed: true }])
  })

  it("writes on from the text a 2.x server listed", async () => {
    const listed = v2Listed("midStream")
    const heard = recorded.v2.midStream.heard as Heard
    const written = await resume(recorded.v2.midStream.sessionID, listed, heard)
    expect(written).toHaveLength(1)
    expect(listedText(listed).length).toBeGreaterThan(100)
    expect(listedText(listed) + written[0]!.delta).toBe(closingText(heard))
  })

  it("leaves out thinking that a 2.x server closes after the answer has begun", async () => {
    const listed = v2Listed("mixed")
    const heard = recorded.v2.mixed.heard as Heard
    const thinking = heard.findIndex((e) => e.type === "message.part.updated" && e.properties.part.type === "reasoning")
    expect(thinking).toBeGreaterThan(0)
    expect(heard[thinking]!.properties.part.text).not.toBe("")
    const written = await resume(recorded.v2.mixed.sessionID, listed, heard)
    expect(written.map((w) => w.kind)).toEqual(["text"])
    expect(listedText(listed) + written[0]!.delta).toBe(closingText(heard))
  })
})
