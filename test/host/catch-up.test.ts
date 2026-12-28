import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { mapMessages } from "../../src/backend/v2/map"
import { catchUp, endsMidTurn } from "../../src/chat/catch-up"
import type { ServerMessageItem } from "../../src/chat/import-session"
import type { ChatBlock, ChatMessage } from "../../src/protocol"

// What a 1.18.30 and a 2.6.7 server list for a turn the panel stopped
// listening to, recorded with a stand-in model: a reply still being written
// (`midStream`, `mixed`) and a turn inside a five second shell command
// (`slowTool`). A 2.x log is as the server answers it, newest
// entry first; the adapter reads it oldest first.
const recorded = JSON.parse(readFileSync(new URL("./recorded/resume-turn.json", import.meta.url), "utf8"))
const v1 = recorded.v1 as Record<"midStream" | "slowTool", { listed: ServerMessageItem[]; listedAtEnd: ServerMessageItem[] }>
const v2Listed = (name: "midStream" | "mixed") =>
  mapMessages(recorded.v2[name].sessionID, "/ws", [...recorded.v2[name].log].reverse()) as unknown as ServerMessageItem[]

const text = (m: ChatMessage | undefined) => (m?.blocks ?? []).flatMap((b) => (b.type === "text" ? [b.text] : [])).join("")
const idOf = (items: ServerMessageItem[], role: string, nth = 0) => items.filter((i) => i.info?.role === role)[nth]!.info!.id!
/** The chat as the panel saved it when it was left: the prompt, and the reply as far as it had come. */
const leftAt = (items: ServerMessageItem[], reply: ChatBlock[]): ChatMessage[] => [
  { id: "u_local", role: "user", backendID: idOf(items, "user"), blocks: [{ type: "text", text: "look at @src/a.ts" }], mentions: ["src/a.ts"] },
  { id: `a_${idOf(items, "assistant")}`, role: "assistant", blocks: reply, pending: true },
]

describe("a chat that was left mid-turn (#884)", () => {
  it("is told from one at rest by how its saved transcript ends", () => {
    const prompt: ChatMessage = { id: "u1", role: "user", blocks: [{ type: "text", text: "hi" }] }
    const reply: ChatMessage = { id: "a_1", role: "assistant", blocks: [{ type: "text", text: "hello" }] }
    expect(endsMidTurn([prompt])).toBe(true)
    expect(endsMidTurn([prompt, { ...reply, pending: true }])).toBe(true)
    expect(endsMidTurn([prompt, { ...reply, pending: false }])).toBe(false)
    expect(endsMidTurn([])).toBe(false)
  })

  it("shows what a 1.x server lists of a reply still being written: nothing, until its text closes", () => {
    const local = leftAt(v1.midStream.listed, [{ type: "text", text: "Paragraph 1 of essay 1" }])
    const caught = catchUp(local, v1.midStream.listed, "/ws", true)
    expect(caught.changed).toBe(true)
    expect(caught.messages).toHaveLength(2)
    expect(caught.messages[0]).toBe(local[0])
    expect(caught.messages[1]).toMatchObject({ id: local[1]!.id, blocks: [] })
    // The stream goes on from the listed part, of which the transcript holds nothing.
    const part = v1.midStream.listed[1]!.parts!.find((p) => p.type === "text")!
    expect(caught.resumed.messageIDs).toEqual([idOf(v1.midStream.listed, "assistant")])
    expect(caught.resumed.parts.get(part.id!)).toBe(0)
  })

  it("shows what a 2.x server lists of it: the text so far, under the id the stream writes it by", () => {
    const listed = v2Listed("midStream")
    const caught = catchUp(leftAt(listed, [{ type: "text", text: "Paragraph 1 of essay 1" }]), listed, "/ws", true)
    const part = listed[1]!.parts![0]!
    expect(text(caught.messages[1])).toBe(part.text)
    expect(part.text!.length).toBeGreaterThan(100)
    // What it cost is not known before it ends: the figures listed so far are not taken.
    expect(caught.messages[1]!.usage).toBeUndefined()
    const streamed = recorded.v2.midStream.heard.find((e: { type: string }) => e.type === "message.part.delta").properties.partID
    expect(part.id).toBe(streamed)
    expect(caught.resumed.parts.get(streamed)).toBe(part.text!.length)
  })

  it("names a 2.x part by its kind and its place among that kind, as the stream does", () => {
    const reply = v2Listed("mixed").filter((i) => i.info?.role === "assistant")[0]!
    expect(reply.parts!.map((p) => [p.type, p.id])).toEqual([
      ["reasoning", `${reply.info!.id}:reasoning:0`],
      ["text", `${reply.info!.id}:text:0`],
      ["tool", `${reply.info!.id}:2`],
    ])
  })

  it("takes a turn that ended while away: its replies whole, the later ones added under the ids the stream gives them", () => {
    const running: ChatBlock = { type: "tool", update: { callID: "call_slowtool_0", tool: "bash", status: "running" } }
    const local = leftAt(v1.slowTool.listed, [running])
    const caught = catchUp(local, v1.slowTool.listedAtEnd, "/ws", false)
    expect(caught.messages.map((m) => m.id)).toEqual(["u_local", local[1]!.id, `a_${idOf(v1.slowTool.listedAtEnd, "assistant", 1)}`])
    expect(caught.messages[1]!.blocks).toMatchObject([{ type: "tool", update: { callID: "call_slowtool_0", status: "completed" } }])
    expect(text(caught.messages[2])).toBe("A one-line answer for slowtool.")
    // What each reply cost comes with it, so the turn's chip adds up as if it had been watched.
    expect(caught.messages.slice(1).map((m) => m.usage)).toMatchObject([
      { model: "stub/stub-model", tokens: { input: 1200, output: 400 } },
      { model: "stub/stub-model", tokens: { input: 1200, output: 400 } },
    ])
    expect(caught.resumed.messageIDs).toEqual([])
    // Caught up, there is nothing more to take.
    expect(catchUp(caught.messages, v1.slowTool.listedAtEnd, "/ws", false).changed).toBe(false)
  })

  it("leaves the replies of earlier turns as the panel has them", () => {
    const [asked, answered] = [idOf(v1.slowTool.listedAtEnd, "user"), idOf(v1.slowTool.listedAtEnd, "assistant")]
    const earlier: ChatMessage = { id: `a_${answered}`, role: "assistant", blocks: [{ type: "text", text: "as the panel saved it" }] }
    const local: ChatMessage[] = [
      { id: "u_first", role: "user", backendID: asked, blocks: [{ type: "text", text: "chat-t slowtool please" }] },
      earlier,
      { id: "u_next", role: "user", blocks: [{ type: "text", text: "and then?" }] },
    ]
    const caught = catchUp(local, v1.slowTool.listedAtEnd, "/ws", false)
    expect(caught.messages[1]).toBe(earlier)
  })

  it("keeps what a subagent did under a reply it brings up to date", () => {
    const running: ChatBlock = { type: "tool", update: { callID: "call_slowtool_0", tool: "bash", status: "running" } }
    const child: ChatBlock = { type: "tool", update: { callID: "child_1", tool: "read", status: "completed" }, actor: { kind: "subagent", sessionID: "ses_child", callID: "call_slowtool_0" } }
    const caught = catchUp(leftAt(v1.slowTool.listed, [running, child]), v1.slowTool.listedAtEnd, "/ws", false)
    expect(caught.messages[1]!.blocks).toMatchObject([{ update: { callID: "call_slowtool_0", status: "completed" } }, child])
    expect(catchUp(caught.messages, v1.slowTool.listedAtEnd, "/ws", false).changed).toBe(false)
  })

  it("gives a prompt whose server id never arrived that id, in place of a second copy", () => {
    const local: ChatMessage[] = [{ id: "u_local", role: "user", blocks: [{ type: "text", text: "chat-a essay please" }] }]
    const caught = catchUp(local, v1.midStream.listed, "/ws", true)
    expect(caught.messages).toEqual([{ ...local[0], backendID: idOf(v1.midStream.listed, "user") }])
  })
})
