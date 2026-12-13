import { describe, it, expect } from "vitest"
import { MentionBook, chatLabel, mentionFile, mentionLines, shortFileLabels } from "../../webview/src/mention-pills"
import type { Attachment } from "../../webview/src/protocol"

const NBSP = " "

function pdf(filename: string, id = filename): Attachment {
  return { id, mime: "application/pdf", filename, dataUrl: "data:application/pdf;base64,AQID", bytes: 3 }
}

describe("shortFileLabels", () => {
  it("names a file by its name alone", () => {
    const labels = shortFileLabels(["webview/src/components/PromptBox.tsx", "webview/src/styles.css"])
    expect(labels.get("webview/src/components/PromptBox.tsx")).toBe("PromptBox.tsx")
    expect(labels.get("webview/src/styles.css")).toBe("styles.css")
  })

  it("adds the folder to both of two files that share a name, and to no other", () => {
    const labels = shortFileLabels(["src/chat/view.ts", "src/inline/view.ts", "src/chat/stream.ts"])
    expect(labels.get("src/chat/view.ts")).toBe("chat/view.ts")
    expect(labels.get("src/inline/view.ts")).toBe("inline/view.ts")
    expect(labels.get("src/chat/stream.ts")).toBe("stream.ts")
  })

  it("goes as many folders up as it takes", () => {
    const labels = shortFileLabels(["a/x/view.ts", "b/x/view.ts"])
    expect(labels.get("a/x/view.ts")).toBe("a/x/view.ts")
    expect(labels.get("b/x/view.ts")).toBe("b/x/view.ts")
  })

  it("leaves a file at the root by its name when a nested one shares it", () => {
    const labels = shortFileLabels(["foo.ts", "src/foo.ts"])
    expect(labels.get("foo.ts")).toBe("foo.ts")
    expect(labels.get("src/foo.ts")).toBe("src/foo.ts")
  })

  // Two selections in one file are told apart by their lines already.
  it("takes two line ranges of one file for one file", () => {
    const labels = shortFileLabels(["src/foo.ts#L5-9", "src/foo.ts#L40", "src/foo.ts"])
    expect([...labels.values()]).toEqual(["foo.ts#L5-9", "foo.ts#L40", "foo.ts"])
  })

  it("tells a ranged file from a file of the same name elsewhere", () => {
    const labels = shortFileLabels(["a/foo.ts#L5-9", "b/foo.ts"])
    expect(labels.get("a/foo.ts#L5-9")).toBe("a/foo.ts#L5-9")
    expect(labels.get("b/foo.ts")).toBe("b/foo.ts")
  })
})

describe("mention line ranges", () => {
  it("reads the file and the lines a mention names", () => {
    expect(mentionFile("src/foo.ts#L5-9")).toBe("src/foo.ts")
    expect(mentionLines("src/foo.ts#L5-9")).toEqual([5, 9])
    expect(mentionLines("src/foo.ts#L40")).toEqual([40, 40])
    expect(mentionFile("src/foo.ts")).toBe("src/foo.ts")
    expect(mentionLines("src/foo.ts")).toBeUndefined()
  })
})

describe("chatLabel", () => {
  it("cuts a long title at a whole word and says so", () => {
    expect(chatLabel("chat:Fix_the_stuck_Thinking_when_a_prompt_is_refused")).toBe(`Fix${NBSP}the${NBSP}stuck${NBSP}Thinking…`)
  })

  it("keeps a title that fits whole, with spaces that do not break the line", () => {
    expect(chatLabel("chat:Old_chat")).toBe(`Old${NBSP}chat`)
  })

  // A label is one token to the mention matcher only while it holds no
  // ordinary space, and the textarea would wrap it at one.
  it("holds no ordinary whitespace", () => {
    expect(chatLabel("chat:Fix_the_stuck_Thinking_when_a_prompt_is_refused")).not.toMatch(/[ \t\n]/)
  })

  it("counts a CJK character as two columns", () => {
    const title = "修复提示被拒绝后一直停留在思考状态的问题"
    expect(chatLabel(`chat:${title}`)).toBe(title.slice(0, 12) + "…")
  })

  it("cuts inside a first word longer than the room", () => {
    expect(chatLabel("chat:https://example.com/a/very/long/path/to/a/page")).toBe("https://example.com/a/ve…")
  })

  it("names a chat saved with no title", () => {
    expect(chatLabel("chat:")).toBe("Untitled")
  })
})

describe("MentionBook.load", () => {
  it("shows each mention by its short label and reads back as the saved text", () => {
    const saved = {
      text: "Why does @webview/src/components/PromptBox.tsx re-wrap? See @chat:Fix_the_stuck_Thinking_when_a_prompt_is_refused and @notes.pdf",
      mentions: ["webview/src/components/PromptBox.tsx"],
      conversationMentions: [{ label: "chat:Fix_the_stuck_Thinking_when_a_prompt_is_refused", id: "c2" }],
      attachments: [pdf("notes.pdf")],
    }
    const book = new MentionBook()
    const shown = book.load(saved)
    expect(shown).toBe(`Why does @PromptBox.tsx re-wrap? See @Fix${NBSP}the${NBSP}stuck${NBSP}Thinking… and @notes.pdf`)
    expect(book.resolve(shown)).toEqual({
      text: saved.text,
      mentions: saved.mentions,
      conversationMentions: saved.conversationMentions,
      attachments: saved.attachments,
    })
  })

  it("describes a pill: the icon of its kind, the folder only for a shared name, the whole mention for the hover", () => {
    const book = new MentionBook()
    book.load({
      text: "@src/chat/view.ts @src/inline/view.ts#L12-40 @README.md @chat:Old_chat @notes.pdf",
      mentions: ["src/chat/view.ts", "src/inline/view.ts#L12-40", "README.md"],
      conversationMentions: [{ label: "chat:Old_chat", id: "old" }],
      attachments: [pdf("notes.pdf")],
    })
    expect(book.pill("chat/view.ts")).toEqual({ kind: "file", icon: "file-code", dir: "chat/", name: "view.ts", title: "src/chat/view.ts" })
    expect(book.pill("inline/view.ts#L12-40")).toEqual({ kind: "file", icon: "file-code", dir: "inline/", name: "view.ts#L12-40", title: "src/inline/view.ts#L12-40" })
    expect(book.pill("README.md")).toEqual({ kind: "file", icon: "markdown", dir: "", name: "README.md", title: "README.md" })
    expect(book.pill(`Old${NBSP}chat`)).toEqual({ kind: "chat", icon: "comment-discussion", dir: "", name: `Old${NBSP}chat`, title: "Old chat" })
    expect(book.pill("notes.pdf")).toEqual({ kind: "attachment", icon: "attach", dir: "", name: "notes.pdf", title: "notes.pdf" })
    expect(book.pill("nothing")).toBeUndefined()
  })

  // Shown short, the plain words would be taken for the file and sent as a
  // second mention of it.
  it("shows a prompt as saved when a short label is already in it as plain words", () => {
    const saved = { text: "is @view.ts the same as @src/chat/view.ts", mentions: ["src/chat/view.ts"] }
    const book = new MentionBook()
    expect(book.load(saved)).toBe(saved.text)
    expect(book.resolve(saved.text)).toMatchObject({ text: saved.text, mentions: ["src/chat/view.ts"] })
  })

  it("keeps a file's name away from an attached file's label", () => {
    const saved = { text: "@docs/notes.pdf against @notes.pdf", mentions: ["docs/notes.pdf"], attachments: [pdf("notes.pdf")] }
    const book = new MentionBook()
    const shown = book.load(saved)
    expect(shown).toBe(saved.text)
    expect(book.pill("notes.pdf")?.kind).toBe("attachment")
    expect(book.pill("docs/notes.pdf")?.kind).toBe("file")
    expect(book.resolve(shown).text).toBe(saved.text)
  })

  it("tells two chats apart whose titles are cut to the same words", () => {
    const saved = {
      text: "@chat:Fix_the_stuck_Thinking_when_refused then @chat:Fix_the_stuck_Thinking_once_more",
      conversationMentions: [
        { label: "chat:Fix_the_stuck_Thinking_when_refused", id: "a" },
        { label: "chat:Fix_the_stuck_Thinking_once_more", id: "b" },
      ],
    }
    const book = new MentionBook()
    const shown = book.load(saved)
    const base = `Fix${NBSP}the${NBSP}stuck${NBSP}Thinking…`
    expect(shown).toBe(`@${base} then @${base}${NBSP}2`)
    expect(book.resolve(shown)).toMatchObject({ text: saved.text, conversationMentions: saved.conversationMentions })
  })

  it("leaves a label a file claims to the file", () => {
    const book = new MentionBook()
    book.load({ text: "@chat:x", mentions: ["chat:x"], conversationMentions: [{ label: "chat:x", id: "c" }] })
    expect(book.resolve("@chat:x")).toMatchObject({ mentions: ["chat:x"], conversationMentions: [] })
  })

  it("still takes a path written out in full for its file", () => {
    const book = new MentionBook()
    book.load({ text: "@src/foo.ts please", mentions: ["src/foo.ts"] })
    expect(book.resolve("@src/foo.ts and @foo.ts again")).toEqual({
      text: "@src/foo.ts and @src/foo.ts again",
      mentions: ["src/foo.ts"],
      conversationMentions: [],
      attachments: [],
    })
  })

  it("replaces what it held", () => {
    const book = new MentionBook()
    book.load({ text: "@src/foo.ts", mentions: ["src/foo.ts"] })
    book.load({ text: "@src/bar.ts", mentions: ["src/bar.ts"] })
    expect([...book.labels()].sort()).toEqual(["bar.ts", "src/bar.ts"])
  })
})

describe("MentionBook.resolve", () => {
  it("lists what the text mentions once each, in the order of the text", () => {
    const book = new MentionBook()
    const shown = book.load({ text: "@src/b.ts @src/a.ts @src/b.ts", mentions: ["src/a.ts", "src/b.ts"] })
    expect(book.resolve(shown).mentions).toEqual(["src/b.ts", "src/a.ts"])
  })

  it("leaves out a mention whose pill is gone from the text", () => {
    const book = new MentionBook()
    book.load({ text: "@src/a.ts @notes.pdf", mentions: ["src/a.ts"], attachments: [pdf("notes.pdf")] })
    expect(book.resolve("nothing left")).toEqual({ text: "nothing left", mentions: [], conversationMentions: [], attachments: [] })
  })

  // The label of an attached file is not saved with the message: a reload
  // works it out from the file names in their order, so that is how it has to
  // be written.
  it("writes attached files' labels as a reload will work them out", () => {
    const first = pdf("a.pdf", "1")
    const second = pdf("a.pdf", "2")
    const book = new MentionBook()
    const shown = book.load({ text: "@a.pdf and @a_2.pdf", attachments: [first, second] })
    const sent = book.resolve(shown.replace("@a.pdf and ", ""))
    expect(sent.text).toBe("@a.pdf")
    expect(sent.attachments).toEqual([second])
    const again = new MentionBook()
    again.load({ text: sent.text, attachments: sent.attachments })
    expect(again.resolve(sent.text).attachments).toEqual([second])
  })
})
