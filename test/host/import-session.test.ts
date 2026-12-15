import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import type { SessionMessageInfo } from "@opencode/client/promise"
import { mapMessages } from "../../src/backend/v2/map"
import { externalSessionSummaries, importedMessages, type ServerMessageItem } from "../../src/chat/import-session"

// User messages that mention files, as scratch servers stored them: 2.5.1 and
// 2.1.4 after a prompt sent through the adapter, 1.19.6 after a file part
// that carries its mention.
const v2Mention = JSON.parse(readFileSync(new URL("./recorded/v2-mention.json", import.meta.url), "utf8")) as {
  stored: Record<"2.5.1" | "2.1.4", SessionMessageInfo>
  storedImage: SessionMessageInfo
}
const v1Mention = JSON.parse(readFileSync(new URL("./recorded/v1-mention.json", import.meta.url), "utf8")) as { message: ServerMessageItem; symbolMessage: ServerMessageItem }
const fromV2 = (entry: SessionMessageInfo) => importedMessages(mapMessages("ses_1", "/ws", [entry]) as ServerMessageItem[], "/ws")[0]!

describe("externalSessionSummaries", () => {
  const bound = new Set(["ses_bound"])
  it("filters child sessions and already-bound sessions, sorts newest first", () => {
    const out = externalSessionSummaries(
      [
        { id: "ses_old", title: "Old chat", time: { created: 100, updated: 200 } },
        { id: "ses_child", parentID: "ses_old", title: "subagent", time: { updated: 999 } },
        { id: "ses_bound", title: "Panel chat", time: { updated: 900 } },
        { id: "ses_new", title: "Fresh TUI chat", time: { updated: 500 } },
      ],
      bound,
    )
    expect(out).toEqual([
      { id: "ses_new", title: "Fresh TUI chat", updatedAt: 500 },
      { id: "ses_old", title: "Old chat", updatedAt: 200 },
    ])
  })

  it("falls back to created time and an Untitled label", () => {
    const out = externalSessionSummaries([{ id: "ses_x", title: "  ", time: { created: 42 } }], new Set())
    expect(out).toEqual([{ id: "ses_x", title: "Untitled session", updatedAt: 42 }])
  })

  it("caps the list", () => {
    const many = Array.from({ length: 80 }, (_, i) => ({
      id: `ses_${i}`,
      title: `chat ${i}`,
      time: { updated: i },
    }))
    expect(externalSessionSummaries(many, new Set())).toHaveLength(50)
  })

  // Two sessions as a 1.19.6 scratch server listed them, the first archived
  // through `PATCH /session/{id}`; only the directory is shortened. A 1.x
  // listing has no filter for the mark.
  it("leaves an archived session out (#778)", () => {
    const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    const listed = [
      { id: "ses_e0e8dcf0fffeQFA3drqxzJAqGM", slug: "brave-wolf", projectID: "global", directory: "/ws", path: "", cost: 0, tokens, title: "archived one", version: "1.19.6", time: { created: 1795052155120, updated: 1795052155120, archived: 1795052155179 } },
      { id: "ses_e0e8dcf1fffebCMPWis3zO1Kzh", slug: "lucky-garden", projectID: "global", directory: "/ws", path: "", cost: 0, tokens, title: "kept one", version: "1.19.6", time: { created: 1795052155104, updated: 1795052155104 } },
    ]
    expect(externalSessionSummaries(listed, new Set()).map((s) => s.title)).toEqual(["kept one"])
  })
})

describe("importedMessages", () => {
  it("rebuilds user and assistant messages with server ids as both id and backendID", () => {
    const out = importedMessages(
      [
        {
          info: { id: "msg_u1", role: "user" },
          parts: [
            { type: "text", text: "fix the bug" },
            { type: "text", text: "injected context", synthetic: true },
          ],
        },
        {
          info: { id: "msg_a1", role: "assistant" },
          parts: [
            { type: "reasoning", text: "thinking" },
            { type: "step-start" },
            {
              type: "tool",
              callID: "call_1",
              tool: "read",
              state: { status: "completed", title: "read file", input: { filePath: "/ws/a.ts" }, output: "ok" },
            },
            { type: "text", text: "done" },
          ],
        },
      ],
      "/ws",
    )
    expect(out).toHaveLength(2)
    expect(out[0]).toMatchObject({
      id: "msg_u1",
      backendID: "msg_u1",
      role: "user",
      blocks: [{ type: "text", text: "fix the bug" }],
    })
    expect(out[1]!.blocks.map((b) => b.type)).toEqual(["reasoning", "tool", "text"])
    const tool = out[1]!.blocks[1]
    expect(tool.type === "tool" && tool.update.input?.filePath).toBe("a.ts")
  })

  it("drops unsettled tool parts from an interrupted session", () => {
    const out = importedMessages(
      [
        {
          info: { id: "msg_a", role: "assistant" },
          parts: [
            { type: "tool", callID: "c1", tool: "bash", state: { status: "running", input: {} } },
            { type: "tool", callID: "c2", tool: "bash", state: { status: "error", input: {}, error: "boom" } },
          ],
        },
      ],
      "/ws",
    )
    expect(out[0]!.blocks).toHaveLength(1)
    const block = out[0]!.blocks[0]
    expect(block.type === "tool" && block.update.status).toBe("error")
  })

  it("maps MessageAbortedError to the Stopped badge, real errors to error text", () => {
    const out = importedMessages(
      [
        {
          info: { id: "msg_stop", role: "assistant", error: { name: "MessageAbortedError" } },
          parts: [{ type: "text", text: "partial" }],
        },
        {
          info: { id: "msg_err", role: "assistant", error: { name: "ApiError", data: { message: "rate limit" } } },
          parts: [{ type: "text", text: "partial" }],
        },
      ],
      "/ws",
    )
    expect(out[0]).toMatchObject({ stopped: true })
    expect(out[0]!.error).toBeUndefined()
    expect(out[1]).toMatchObject({ error: "rate limit" })
  })

  it("hides the panel's own context part, which precedes the typed text (#666)", () => {
    const out = importedMessages(
      [
        {
          info: { id: "msg_u1", role: "user" },
          parts: [
            { type: "text", text: "Workspace:\n- Name: repo\n\n## README.md\n```md\n# Repo\n```", synthetic: true },
            { type: "text", text: "how hard is this project" },
          ],
        },
      ],
      "/ws",
    )
    expect(out).toHaveLength(1)
    expect(out[0]!.blocks).toEqual([{ type: "text", text: "how hard is this project" }])
  })

  // The first message is one recorded from a 1.19.5 scratch server: a data:
  // image is stored as sent, and a file:// image comes back as a synthetic
  // Read line plus a file part holding the bytes as a data URL.
  it("turns a user message's file parts into attachment blocks (#736)", () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    const out = importedMessages(
      [
        {
          info: { id: "msg_u1", role: "user" },
          parts: [
            { type: "text", text: "look at these" },
            { type: "file", mime: "image/png", filename: "dot.png", url: `data:image/png;base64,${png}` },
            { type: "text", text: 'Called the Read tool with the following input: {"filePath":"/ws/dot2.png"}', synthetic: true },
            { type: "file", mime: "image/png", filename: "dot2.png", url: `data:image/png;base64,${png}` },
          ],
        },
        { info: { id: "msg_u2", role: "user" }, parts: [{ type: "file", mime: "text/plain", filename: "a.txt", url: "data:text/plain;base64,aGVsbG8K" }] },
      ],
      "/ws",
    )
    expect(out.map((m) => m.id)).toEqual(["msg_u1", "msg_u2"])
    expect(out[0]!.blocks).toEqual([
      { type: "attachment", mime: "image/png", filename: "dot.png", dataUrl: `data:image/png;base64,${png}`, bytes: 68 },
      { type: "attachment", mime: "image/png", filename: "dot2.png", dataUrl: `data:image/png;base64,${png}`, bytes: 68 },
      { type: "text", text: "look at these" },
    ])
    expect(out[1]!.blocks).toEqual([
      { type: "attachment", mime: "text/plain", filename: "a.txt", dataUrl: "data:text/plain;base64,aGVsbG8K", bytes: 6 },
      { type: "text", text: "" },
    ])
  })

  it("reads a text file the message mentions back as a mention, on both lines (#844)", () => {
    const v2 = fromV2(v2Mention.stored["2.5.1"])
    expect(v2.mentions).toEqual(["src/chat/view.ts", "docs/notes.md#L1-2"])
    expect(v2.blocks).toEqual([{ type: "text", text: "Compare @src/chat/view.ts with @docs/notes.md#L1-2" }])
    const v1 = importedMessages([v1Mention.message], "/ws")[0]!
    expect(v1.mentions).toEqual(["src/chat/view.ts"])
    expect(v1.blocks).toEqual([{ type: "text", text: "Explain @src/chat/view.ts" }])
  })

  // A resend reads a mention from disk as text and sends an attachment's own
  // bytes, so an image has to stay an attachment; and bytes that no source
  // ties to a file on disk (2.1.4 keeps none) may have no file to read.
  it("keeps a mentioned image, a file nothing ties to disk, and a symbol's file as attachments (#844)", () => {
    const image = fromV2(v2Mention.storedImage)
    expect(image.mentions).toBeUndefined()
    expect(image.blocks.map((b) => b.type)).toEqual(["attachment", "text"])
    expect(image.blocks[0]).toMatchObject({ mime: "image/png", filename: "docs/logo.png" })
    const older = fromV2(v2Mention.stored["2.1.4"])
    expect(older.mentions).toBeUndefined()
    expect(older.blocks.map((b) => b.type)).toEqual(["attachment", "attachment", "text"])
    // A symbol's `@open`, as 1.19.6 stored it, names no file to read.
    const symbol = importedMessages([v1Mention.symbolMessage], "/ws")[0]!
    expect(symbol.mentions).toBeUndefined()
    expect(symbol.blocks.map((b) => b.type)).toEqual(["attachment", "text"])
  })

  // The 1.19.6 message again, changed in one place each time: a part from
  // another client need not follow the panel's own habits.
  it("keeps a file as an attachment when the text holds no @mention of it (#844)", () => {
    const { info, parts } = v1Mention.message
    const retold = (change: (part: NonNullable<ServerMessageItem["parts"]>[number]) => object) =>
      importedMessages([{ info, parts: parts!.map((part) => ({ ...part, ...change(part) })) }], "/ws")[0]!
    const textChanged = retold((part) => (part.type === "text" && !part.synthetic ? { text: "Explain the view" } : {}))
    const noAt = retold((part) => (part.type === "file" ? { source: { type: "file", text: { value: "src/chat/view.ts" } } } : {}))
    for (const message of [textChanged, noAt]) {
      expect(message.mentions).toBeUndefined()
      expect(message.blocks.map((b) => b.type)).toEqual(["attachment", "text"])
    }
  })

  it("keeps the compaction summary flag and skips empty messages", () => {
    const out = importedMessages(
      [
        { info: { id: "msg_sum", role: "assistant", summary: true }, parts: [{ type: "text", text: "recap" }] },
        { info: { id: "msg_empty", role: "assistant" }, parts: [{ type: "step-start" }] },
        { info: { id: "msg_ctx", role: "user" }, parts: [{ type: "text", text: "ctx", synthetic: true }] },
      ],
      "/ws",
    )
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ id: "msg_sum", summary: true })
  })

  it("relativizes patch part files against the backend directory", () => {
    const out = importedMessages(
      [
        {
          info: { id: "msg_p", role: "assistant" },
          parts: [{ type: "patch", files: ["/ws/src/a.ts", "/ws/b.ts"] }],
        },
      ],
      "/ws",
    )
    expect(out[0]!.blocks[0]).toEqual({ type: "patch", files: ["src/a.ts", "b.ts"] })
  })
})
