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

  // Only the file whose name is taken goes by more than its name.
  it("keeps a file's name away from an attached file's label", () => {
    const saved = {
      text: "@docs/notes.pdf against @notes.pdf in @src/a.ts",
      mentions: ["docs/notes.pdf", "src/a.ts"],
      attachments: [pdf("notes.pdf")],
    }
    const book = new MentionBook()
    const shown = book.load(saved)
    expect(shown).toBe("@docs/notes.pdf against @notes.pdf in @a.ts")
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

describe("MentionBook.placeFile", () => {
  it("puts the file's name where the query was, a space after it and the caret past that", () => {
    const book = new MentionBook()
    const placed = book.placeFile("webview/src/styles.css", "see @sty now", 4, 8)
    expect(placed).toEqual({ text: "see @styles.css now", caret: 16 })
    expect(book.resolve(placed.text)).toMatchObject({ text: "see @webview/src/styles.css now", mentions: ["webview/src/styles.css"] })
  })

  it("adds the space the text lacks", () => {
    const book = new MentionBook()
    expect(book.placeFile("src/a.ts", "@a", 0, 2)).toEqual({ text: "@a.ts ", caret: 6 })
  })

  it("gives both files their folders when a second one has the first one's name", () => {
    const book = new MentionBook()
    const first = book.placeFile("src/chat/view.ts", "@", 0, 1)
    expect(first.text).toBe("@view.ts ")
    const second = book.placeFile("src/inline/view.ts", first.text + "and @inl", 13, 17)
    expect(second.text).toBe("@chat/view.ts and @inline/view.ts ")
    // The caret sits after the new pill's space, wherever the rename moved it.
    expect(second.caret).toBe(second.text.length)
    expect(book.resolve(second.text)).toMatchObject({
      text: "@src/chat/view.ts and @src/inline/view.ts ",
      mentions: ["src/chat/view.ts", "src/inline/view.ts"],
    })
  })

  it("renames a pill after the caret too, and leaves the caret where the new one ends", () => {
    const book = new MentionBook()
    const first = book.placeFile("src/chat/view.ts", "x  @", 3, 4)
    const second = book.placeFile("src/inline/view.ts", "@" + first.text.slice(1), 0, 1)
    expect(second.text).toBe("@inline/view.ts  @chat/view.ts ")
    expect(second.caret).toBe(16)
  })

  it("shows one file by one label however often it is picked", () => {
    const book = new MentionBook()
    const first = book.placeFile("src/foo.ts", "@", 0, 1)
    const second = book.placeFile("src/foo.ts", first.text + "@", first.text.length, first.text.length + 1)
    expect(second.text).toBe("@foo.ts @foo.ts ")
    expect(book.resolve(second.text).mentions).toEqual(["src/foo.ts"])
  })

  // A label nothing in the text shows any more is free for another file.
  it("gives a deleted pill's label to another file of that name", () => {
    const book = new MentionBook()
    book.placeFile("src/chat/view.ts", "@", 0, 1)
    const placed = book.placeFile("src/inline/view.ts", "@", 0, 1)
    expect(placed.text).toBe("@view.ts ")
    expect(book.resolve(placed.text).mentions).toEqual(["src/inline/view.ts"])
  })

  it("takes the one name a file at the root has from an attached file", () => {
    const book = new MentionBook()
    const attached = book.attach([pdf("notes.pdf")], "", 0)
    expect(attached.text).toBe("@notes.pdf ")
    const placed = book.placeFile("notes.pdf", attached.text + "@", attached.text.length, attached.text.length + 1)
    expect(placed.text).toBe("@notes_2.pdf @notes.pdf ")
    const sent = book.resolve(placed.text)
    expect(sent.mentions).toEqual(["notes.pdf"])
    expect(sent.attachments.map((a) => a.filename)).toEqual(["notes.pdf"])
    // As a reload works the attached file's label out, beside a path of the same name.
    expect(sent.text).toBe("@notes_2.pdf @notes.pdf ")
    const again = new MentionBook()
    const shown = again.load({ text: sent.text, mentions: sent.mentions, attachments: sent.attachments })
    expect(again.resolve(shown)).toEqual(sent)
  })

  it("takes a path typed out in full for the file picked before", () => {
    const book = new MentionBook()
    book.placeFile("src/foo.ts", "@", 0, 1)
    expect(book.resolve("@src/foo.ts typed").mentions).toEqual(["src/foo.ts"])
  })
})

describe("MentionBook.placeChat", () => {
  it("shows a chat by its title and sends its saved label", () => {
    const book = new MentionBook()
    const placed = book.placeChat({ id: "c2", title: "Fix the stuck Thinking when a prompt is refused" }, "as in @", 6, 7)
    expect(placed.text).toBe(`as in @Fix${NBSP}the${NBSP}stuck${NBSP}Thinking\u2026 `)
    expect(book.resolve(placed.text)).toMatchObject({
      text: "as in @chat:Fix_the_stuck_Thinking_when_a_prompt_is_refused ",
      conversationMentions: [{ label: "chat:Fix_the_stuck_Thinking_when_a_prompt_is_refused", id: "c2" }],
    })
  })

  it("shows one chat by one label however often it is picked", () => {
    const book = new MentionBook()
    const first = book.placeChat({ id: "c", title: "Old chat" }, "@", 0, 1)
    const second = book.placeChat({ id: "c", title: "Old chat" }, first.text + "@", first.text.length, first.text.length + 1)
    expect(second.text).toBe(`@Old${NBSP}chat @Old${NBSP}chat `)
    expect(book.resolve(second.text).conversationMentions).toEqual([{ label: "chat:Old_chat", id: "c" }])
  })

  it("tells apart two picked chats whose titles are cut to the same words", () => {
    const book = new MentionBook()
    const first = book.placeChat({ id: "a", title: "Fix the stuck Thinking when refused" }, "@", 0, 1)
    const second = book.placeChat({ id: "b", title: "Fix the stuck Thinking once more" }, first.text + "@", first.text.length, first.text.length + 1)
    const base = `Fix${NBSP}the${NBSP}stuck${NBSP}Thinking\u2026`
    expect(second.text).toBe(`@${base} @${base}${NBSP}2 `)
    expect(book.resolve(second.text).conversationMentions.map((c) => c.id)).toEqual(["a", "b"])
  })

  it("numbers a second chat of the same title, on screen and in what is sent", () => {
    const book = new MentionBook()
    const first = book.placeChat({ id: "a", title: "Untitled" }, "@", 0, 1)
    const second = book.placeChat({ id: "b", title: "Untitled" }, first.text + "@", first.text.length, first.text.length + 1)
    expect(second.text).toBe(`@Untitled @Untitled${NBSP}2 `)
    expect(book.resolve(second.text)).toMatchObject({
      text: "@chat:Untitled @chat:Untitled_2 ",
      conversationMentions: [
        { label: "chat:Untitled", id: "a" },
        { label: "chat:Untitled_2", id: "b" },
      ],
    })
  })
})

describe("MentionBook.attach", () => {
  it("puts each attached file at the caret as a pill, apart from the word before", () => {
    const book = new MentionBook()
    const placed = book.attach([pdf("a.pdf"), pdf("b c.pdf")], "read", 4)
    expect(placed).toEqual({ text: "read @a.pdf @b_c.pdf ", caret: 21 })
    expect(book.resolve(placed.text).attachments.map((a) => a.filename)).toEqual(["a.pdf", "b c.pdf"])
  })

  it("leaves the space after the caret to do for its own", () => {
    const book = new MentionBook()
    expect(book.attach([pdf("a.pdf")], "x  y", 2)).toEqual({ text: "x @a.pdf y", caret: 8 })
  })

  it("keeps an attached file's label away from a pill already in the text", () => {
    const book = new MentionBook()
    const file = book.placeFile("docs/notes.pdf", "@", 0, 1)
    const placed = book.attach([pdf("notes.pdf")], file.text, file.text.length)
    expect(placed.text).toBe("@notes.pdf @notes_2.pdf ")
    const sent = book.resolve(placed.text)
    expect(sent.text).toBe("@docs/notes.pdf @notes.pdf ")
    // What was sent reads back as the same file and the same attachment.
    const again = new MentionBook()
    const shown = again.load({ text: sent.text, mentions: sent.mentions, attachments: sent.attachments })
    expect(again.resolve(shown)).toEqual(sent)
  })
})

describe("MentionBook snapshot", () => {
  it("puts back the labels of a draft set aside", () => {
    const book = new MentionBook()
    const draft = book.placeFile("src/chat/view.ts", "@", 0, 1)
    const kept = book.snapshot()
    book.load({ text: "@src/inline/view.ts", mentions: ["src/inline/view.ts"] })
    expect(book.resolve(draft.text).mentions).toEqual(["src/inline/view.ts"])
    book.restore(kept)
    expect(book.resolve(draft.text).mentions).toEqual(["src/chat/view.ts"])
  })

  // A pill picked later renames labels in place; what was set aside is a copy.
  it("is untouched by what is picked after it was taken or after it was put back", () => {
    const book = new MentionBook()
    const draft = book.placeFile("src/chat/view.ts", "@", 0, 1)
    const kept = book.snapshot()
    const pickAnother = () => book.placeFile("src/inline/view.ts", draft.text + "@", draft.text.length, draft.text.length + 1)
    pickAnother()
    book.restore(kept)
    expect(book.resolve(draft.text).mentions).toEqual(["src/chat/view.ts"])
    pickAnother()
    book.restore(kept)
    expect(book.resolve(draft.text).mentions).toEqual(["src/chat/view.ts"])
  })
})
