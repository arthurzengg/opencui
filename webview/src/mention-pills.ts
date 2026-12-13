import type { Attachment, ConversationMention } from "./protocol"
import { fileTypeCodicon } from "./file-icons"
import { findMentionRanges, makeAttachmentLabel, makeConversationLabel } from "./mention-tokens"

/**
 * How a mention reads on screen (#841). A composer and a sent message show a
 * mention by a short label: a file by its name, a chat by its title. What is
 * saved and sent keeps the full form (`@src/chat/view.ts`,
 * `@chat:Title_with_underscores`): that is what the host reads and what every
 * conversation saved before holds. The short form therefore lives only in a
 * MentionBook, which turns saved text into shown text (`load`) and shown text
 * back into saved text (`resolve`).
 */

export type MentionTarget =
  | { kind: "file"; path: string }
  | { kind: "chat"; id: string; saved: string }
  | { kind: "attachment"; attachment: Attachment }

export type Pill = {
  kind: MentionTarget["kind"]
  /** Codicon suffix, drawn where the `@` stands. */
  icon: string
  /** A file's folder with its slash, there only when another mention has the same name. */
  dir: string
  name: string
  /** The mention in full, for the hover. */
  title: string
}

export type SavedPrompt = {
  text: string
  mentions?: string[]
  conversationMentions?: ConversationMention[]
  attachments?: Attachment[]
}

export type ResolvedPrompt = {
  text: string
  mentions: string[]
  conversationMentions: ConversationMention[]
  attachments: Attachment[]
}

/** New text and where the caret goes in it. */
export type Placed = { text: string; caret: number }

type Range = { start: number; end: number }
type Entries = ReadonlyMap<string, MentionTarget>

const NBSP = " "
const ELLIPSIS = "…"
/** Room for a chat's title, in columns of the UI font. */
export const CHAT_LABEL_COLUMNS = 24

const LINE_RANGE = /#L(\d+)(?:-(\d+))?$/

/** A file mention may end in a line range (`src/foo.ts#L5-9`); the file is what precedes it. */
export function mentionFile(mention: string): string {
  return mention.replace(LINE_RANGE, "")
}

/** The lines a file mention names, first and last, 1-based. */
export function mentionLines(mention: string): [number, number] | undefined {
  const match = LINE_RANGE.exec(mention)
  if (!match) return undefined
  const first = Number(match[1])
  return [first, match[2] ? Number(match[2]) : first]
}

/**
 * The shortest ending of each path that tells it from the others: the name,
 * and as many folders before it as it takes when two files share one
 * (`chat/view.ts`, `inline/view.ts`). Two ranges of one file are one file
 * here; their ranges already tell them apart.
 */
export function shortFileLabels(mentions: string[]): Map<string, string> {
  const depth = new Map<string, number>()
  for (const mention of mentions) depth.set(mention, 1)
  const label = (mention: string) => mention.split("/").slice(-depth.get(mention)!).join("/")
  for (;;) {
    const sharing = new Map<string, Set<string>>()
    for (const mention of depth.keys()) {
      const key = mentionFile(label(mention))
      sharing.set(key, (sharing.get(key) ?? new Set()).add(mentionFile(mention)))
    }
    let grew = false
    for (const mention of depth.keys()) {
      if (sharing.get(mentionFile(label(mention)))!.size < 2) continue
      if (depth.get(mention)! >= mention.split("/").length) continue
      depth.set(mention, depth.get(mention)! + 1)
      grew = true
    }
    if (!grew) break
  }
  return new Map([...depth.keys()].map((mention) => [mention, label(mention)]))
}

const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/

/** A CJK or fullwidth character takes two columns, and so does anything past the basic plane. */
function columns(text: string): number {
  let total = 0
  for (const ch of text) total += ch.length > 1 || WIDE.test(ch) ? 2 : 1
  return total
}

function chatWords(saved: string): string[] {
  return saved.replace(/^chat:/, "").split("_").filter(Boolean)
}

/**
 * A chat's label from its saved one: the title's words, as many as fit,
 * joined by non-breaking spaces so the label is one token to the mention
 * matcher and stays on one line. A title with no space to cut at (a CJK
 * title, a URL) is cut where the room ends.
 */
export function chatLabel(saved: string): string {
  const words = chatWords(saved)
  if (words.length === 0) return "Untitled"
  let out = ""
  let used = 0
  for (const word of words) {
    const need = columns(word) + (out ? 1 : 0)
    if (used + need > CHAT_LABEL_COLUMNS) break
    out += (out ? NBSP : "") + word
    used += need
  }
  if (!out) {
    for (const ch of words[0]!) {
      if (used + columns(ch) > CHAT_LABEL_COLUMNS) break
      out += ch
      used += columns(ch)
    }
  }
  return out === words.join(NBSP) ? out : out + ELLIPSIS
}

function pillOf(label: string, target: MentionTarget): Pill {
  if (target.kind === "chat") {
    return { kind: "chat", icon: "comment-discussion", dir: "", name: label, title: chatWords(target.saved).join(" ") || label }
  }
  if (target.kind === "attachment") {
    return { kind: "attachment", icon: "attach", dir: "", name: label, title: target.attachment.filename }
  }
  const slash = label.lastIndexOf("/")
  const name = label.slice(slash + 1)
  return { kind: "file", icon: fileTypeCodicon(mentionFile(name)), dir: label.slice(0, slash + 1), name, title: target.path }
}

function sameTarget(a: MentionTarget, b: MentionTarget): boolean {
  if (a.kind === "file") return b.kind === "file" && a.path === b.path
  if (a.kind === "chat") return b.kind === "chat" && a.id === b.id
  return b.kind === "attachment" && a.attachment === b.attachment
}

/** A path's endings from `from` on, each one folder longer, the whole path last. */
function endings(path: string, from: string): string[] {
  const parts = path.split("/")
  const out: string[] = []
  for (let depth = from.split("/").length; depth <= parts.length; depth++) out.push(parts.slice(-depth).join("/"))
  return out
}

/** `base`, or the first of `base 2`, `base 3`, … nobody holds. */
function numbered(base: string, taken: (label: string) => boolean): string {
  if (!taken(base)) return base
  let n = 2
  while (taken(`${base}${NBSP}${n}`)) n++
  return `${base}${NBSP}${n}`
}

/** `text` with every mention token named in `naming` written under its other name. */
function rewrite(text: string, ranges: Range[], naming: ReadonlyMap<string, string>, from = 0, to = text.length): string {
  let out = ""
  let cursor = from
  for (const r of ranges) {
    if (r.start < from || r.end > to) continue
    const next = naming.get(text.slice(r.start + 1, r.end))
    if (next === undefined) continue
    out += text.slice(cursor, r.start) + "@" + next
    cursor = r.end
  }
  return out + text.slice(cursor, to)
}

/** What a saved prompt's tokens stand for, by the label each has in the saved text. */
function savedTargets(saved: SavedPrompt): Map<string, MentionTarget> {
  const targets = new Map<string, MentionTarget>()
  const mentions = (saved.mentions ?? []).filter(Boolean)
  // An attached file's label is not saved; it is worked out again from the
  // file names in their order, as `resolve` wrote it.
  const taken = new Set(mentions)
  for (const attachment of saved.attachments ?? []) {
    const label = makeAttachmentLabel(attachment.filename, taken)
    taken.add(label)
    targets.set(label, { kind: "attachment", attachment })
  }
  for (const path of mentions) targets.set(path, { kind: "file", path })
  for (const { label, id } of saved.conversationMentions ?? []) {
    // A label a file already claims keeps its first binding.
    if (!label || !id || targets.has(label)) continue
    targets.set(label, { kind: "chat", id, saved: label })
  }
  return targets
}

function shortEntries(targets: Entries): { entries: Map<string, MentionTarget>; naming: Map<string, string> } {
  const entries = new Map<string, MentionTarget>()
  const naming = new Map<string, string>()
  const short = shortFileLabels([...targets.values()].flatMap((t) => (t.kind === "file" ? [t.path] : [])))
  const taken = (label: string) => entries.has(label)
  for (const [saved, target] of targets) {
    const label =
      target.kind === "attachment"
        ? saved
        : target.kind === "chat"
          ? numbered(chatLabel(saved), taken)
          : (endings(target.path, short.get(target.path)!).find((l) => !taken(l)) ?? target.path)
    entries.set(label, target)
    naming.set(saved, label)
  }
  // The full form stays a name too: a path typed out in full is still its file.
  for (const [saved, target] of targets) {
    if (!taken(saved)) entries.set(saved, target)
  }
  return { entries, naming }
}

function resolveWith(text: string, entries: Entries): ResolvedPrompt {
  const ranges = findMentionRanges(text, new Set(entries.keys()))
  const shown = ranges.map((r) => text.slice(r.start + 1, r.end))
  const mentions: string[] = []
  const conversationMentions: ConversationMention[] = []
  const attachments: Attachment[] = []
  for (const label of shown) {
    const target = entries.get(label)!
    if (target.kind === "file") {
      if (!mentions.includes(target.path)) mentions.push(target.path)
    } else if (target.kind === "chat") {
      if (!conversationMentions.some((c) => c.label === target.saved)) conversationMentions.push({ label: target.saved, id: target.id })
    } else if (!attachments.includes(target.attachment)) {
      attachments.push(target.attachment)
    }
  }
  const taken = new Set(mentions)
  const attached = new Map<Attachment, string>()
  for (const attachment of attachments) {
    const label = makeAttachmentLabel(attachment.filename, taken)
    taken.add(label)
    attached.set(attachment, label)
  }
  const naming = new Map<string, string>()
  for (const label of shown) {
    const target = entries.get(label)!
    naming.set(label, target.kind === "file" ? target.path : target.kind === "chat" ? target.saved : attached.get(target.attachment)!)
  }
  return { text: rewrite(text, ranges, naming), mentions, conversationMentions, attachments }
}

/** The mentions of one composer or one sent message: each label shown, and what it stands for. */
export class MentionBook {
  private entries = new Map<string, MentionTarget>()

  labels(): Set<string> {
    return new Set(this.entries.keys())
  }

  target(label: string): MentionTarget | undefined {
    return this.entries.get(label)
  }

  pill(label: string): Pill | undefined {
    const target = this.entries.get(label)
    return target && pillOf(label, target)
  }

  clear() {
    this.entries.clear()
  }

  snapshot(): Entries {
    return new Map(this.entries)
  }

  restore(entries: Entries) {
    this.entries = new Map(entries)
  }

  /**
   * Take a saved prompt in place of whatever was held, and answer its text as
   * shown. The short labels are kept only if they read back as the saved text
   * exactly: a prompt that also holds `@view.ts` as plain words would have
   * those words taken for the file. Such a prompt is shown as it was saved.
   */
  load(saved: SavedPrompt): string {
    const targets = savedTargets(saved)
    const short = shortEntries(targets)
    const shown = rewrite(saved.text, findMentionRanges(saved.text, new Set(targets.keys())), short.naming)
    if (resolveWith(shown, short.entries).text === saved.text) {
      this.entries = short.entries
      return shown
    }
    this.entries = targets
    return saved.text
  }

  /** The shown text as it is saved and sent, with what it mentions, in the order of the text. */
  resolve(text: string): ResolvedPrompt {
    return resolveWith(text, this.entries)
  }

  /**
   * Put a file's pill in place of `text[start, end)`, the `@query` a picker
   * completes. A file whose name another pill in the text already shows gets
   * its folder, and so does that pill.
   */
  placeFile(path: string, text: string, start: number, end: number): Placed {
    const ranges = this.rangesOutside(text, start, end)
    const shown = new Set(ranges.map((r) => text.slice(r.start + 1, r.end)))
    // A label nothing in the text shows is left over from a pill since deleted.
    const free = (label: string, target: MentionTarget) => {
      const holder = this.entries.get(label)
      return !holder || sameTarget(holder, target) || !shown.has(label)
    }
    const files = new Map<string, string>()
    for (const label of shown) {
      const target = this.entries.get(label)
      if (target?.kind === "file") files.set(target.path, label)
    }
    const together = shortFileLabels([...new Set([...files.keys(), path])])
    const naming = new Map<string, string>()
    for (const [other, old] of files) {
      const want = together.get(other)!
      if (other === path || want.length <= old.length) continue
      const target: MentionTarget = { kind: "file", path: other }
      const label = endings(other, want).find((l) => free(l, target)) ?? other
      this.entries.delete(old)
      this.entries.set(label, target)
      shown.delete(old)
      shown.add(label)
      naming.set(old, label)
    }
    const target: MentionTarget = { kind: "file", path }
    let label = files.get(path) ?? endings(path, together.get(path)!).find((l) => free(l, target))
    if (label === undefined) {
      // A file at the root has one name, and something else in the text goes by it.
      label = path
      this.rename(label, naming)
    }
    this.entries.set(label, target)
    if (free(path, target)) this.entries.set(path, target)
    return this.splice(text, start, end, label, ranges, naming)
  }

  /** Put a chat's pill in place of `text[start, end)`. */
  placeChat(chat: { id: string; title: string }, text: string, start: number, end: number): Placed {
    const held = [...this.entries].find(([, t]) => t.kind === "chat" && t.id === chat.id)
    let label = held?.[0]
    if (label === undefined) {
      const savedLabels = new Set<string>()
      for (const target of this.entries.values()) {
        if (target.kind === "file") savedLabels.add(target.path)
        if (target.kind === "chat") savedLabels.add(target.saved)
      }
      const saved = makeConversationLabel(chat.title, savedLabels)
      label = numbered(chatLabel(saved), (l) => this.entries.has(l))
      this.entries.set(label, { kind: "chat", id: chat.id, saved })
    }
    return this.splice(text, start, end, label, this.rangesOutside(text, start, end), new Map())
  }

  /** Put attached files at the caret, each a pill with a space after it. */
  attach(attachments: Attachment[], text: string, caret: number): Placed {
    let insertion = ""
    for (const attachment of attachments) {
      const label = makeAttachmentLabel(attachment.filename, this.labels())
      this.entries.set(label, { kind: "attachment", attachment })
      insertion += "@" + label + " "
    }
    const before = text.slice(0, caret)
    const after = text.slice(caret)
    const last = before.slice(-1)
    const lead = last !== "" && !/\s/.test(last) ? " " : ""
    const placed = lead + (after.startsWith(" ") ? insertion.trimEnd() : insertion)
    return { text: before + placed + after, caret: before.length + placed.length }
  }

  private rangesOutside(text: string, start: number, end: number): Range[] {
    return findMentionRanges(text, this.labels()).filter((r) => r.end <= start || r.start >= end)
  }

  /** Give `label` up: whatever holds it goes by another name from now on. */
  private rename(label: string, naming: Map<string, string>) {
    const holder = this.entries.get(label)
    if (!holder) return
    const taken = (l: string) => this.entries.has(l)
    const next =
      holder.kind === "attachment"
        ? makeAttachmentLabel(holder.attachment.filename, this.labels())
        : holder.kind === "chat"
          ? numbered(label, taken)
          : holder.path
    this.entries.delete(label)
    this.entries.set(next, holder)
    naming.set(label, next)
  }

  private splice(text: string, start: number, end: number, label: string, ranges: Range[], naming: ReadonlyMap<string, string>): Placed {
    const head = rewrite(text, ranges, naming, 0, start)
    const tail = rewrite(text, ranges, naming, end)
    const insert = "@" + label
    return { text: head + insert + (tail.startsWith(" ") ? "" : " ") + tail, caret: head.length + insert.length + 1 }
  }
}
