import type { ChatBlock, ChatMessage } from "../protocol"
import { importedMessages, type ServerMessageItem } from "./import-session"
import { extractUsage, type MessageUsage } from "./stream"

/**
 * What a re-opened stream goes on from (#884): the replies the server
 * already lists, and how much of each text part the transcript now holds.
 */
export type Resumed = { messageIDs: string[]; parts: Map<string, number> }

export type CaughtUp = { messages: ChatMessage[]; changed: boolean; resumed: Resumed }

/**
 * The chat as saved stops inside a turn: a prompt with no reply yet, or a
 * reply still being written. Only such a chat has anything to catch up on.
 * A chat left at rest is whole as saved, and the server can list more than
 * it should show: the turns an /undo took back stay in its list until the
 * next prompt (recorded from 1.18.30 and 2.6.7).
 */
export function endsMidTurn(messages: readonly ChatMessage[]): boolean {
  const last = messages.at(-1)
  return !!last && (last.role === "user" || last.pending === true)
}

/** The id the server knows a message by: kept on it, or read off a reply the stream wrote. */
export const serverIDOf = (m: ChatMessage) => m.backendID ?? (m.role === "assistant" && m.id.startsWith("a_") ? m.id.slice(2) : undefined)

// A subagent's calls reach the panel on the stream alone: the server lists
// them under the child session, not in the parent's reply.
const fromSubagent = (b: ChatBlock) => (b.type === "tool" || b.type === "patch") && b.actor?.kind === "subagent"

/**
 * Brings a transcript that stopped mid-turn up to what the server lists.
 * Local messages stay as they are (they carry what the server does not: a
 * prompt's mentions, a reply's usage); the replies of the unfinished turn
 * take the server's content, and what the server has beyond them is added.
 *
 * `running` is a turn still going on. The server then lists only what is
 * closed: a 1.x server lists a text part empty until it ends, a 2.x server
 * with its text so far. The reply shows what is listed and no more, since
 * the stream writes the rest when the part closes.
 */
export function catchUp(local: readonly ChatMessage[], items: ServerMessageItem[], cwd: string, running: boolean): CaughtUp {
  const messages = [...local]
  const turnStart = messages.findLastIndex((m) => m.role === "user")
  const at = new Map<string, number>()
  messages.forEach((m, i) => {
    const id = serverIDOf(m)
    if (id) at.set(id, i)
  })
  let changed = false

  // What a finished reply cost comes with its listing. One the panel saw end
  // has its figures already.
  const usage = new Map<string, MessageUsage>()
  for (const item of items) {
    const info = item.info as { id?: string; role?: string; finish?: string } | undefined
    const figures = info?.id && info.role === "assistant" && info.finish ? extractUsage(info) : undefined
    if (figures) usage.set(info!.id!, figures)
  }

  const listed = new Set<string>()
  for (const server of importedMessages(items, cwd)) {
    const id = server.backendID
    if (!id) continue
    listed.add(id)
    // The id a reply has on the stream, so a stream opened again writes on in it.
    const figures = usage.get(id)
    const theirs: ChatMessage = server.role === "assistant" ? { ...server, id: `a_${id}`, ...(figures ? { usage: figures } : {}) } : server
    const index = at.get(id)
    if (index !== undefined) {
      const mine = messages[index]!
      if (mine.role !== "assistant" || theirs.role !== "assistant" || index <= turnStart) continue
      const own = mine.blocks.filter((b) => !fromSubagent(b))
      const settled = mine.usage !== undefined || figures === undefined
      if (settled && JSON.stringify(own) === JSON.stringify(theirs.blocks) && mine.error === theirs.error && mine.stopped === theirs.stopped) continue
      messages[index] = {
        ...mine,
        ...(settled ? {} : { usage: figures }),
        blocks: [...theirs.blocks, ...mine.blocks.filter(fromSubagent)],
        ...(theirs.summary !== undefined ? { summary: theirs.summary } : {}),
        ...(theirs.stopped !== undefined ? { stopped: theirs.stopped } : {}),
        ...(theirs.error !== undefined ? { error: theirs.error } : {}),
      }
      changed = true
      continue
    }
    // A prompt whose server id never reached the panel is the one the server lists next.
    const last = messages.at(-1)
    if (theirs.role === "user" && last?.role === "user" && !last.backendID) {
      messages[messages.length - 1] = { ...last, backendID: id }
      at.set(id, messages.length - 1)
      changed = true
      continue
    }
    at.set(id, messages.length)
    messages.push(theirs)
    changed = true
  }

  const resumed: Resumed = { messageIDs: [], parts: new Map() }
  if (!running) return { messages, changed, resumed }

  for (const item of items) {
    const id = item.info?.id
    if (!id || item.info?.role !== "assistant") continue
    resumed.messageIDs.push(id)
    for (const part of item.parts ?? []) {
      if ((part.type === "text" || part.type === "reasoning") && part.id) resumed.parts.set(part.id, part.text?.length ?? 0)
    }
    // A reply with nothing closed yet is not listed above, and what the
    // panel showed of it when it left is the start of a part still open.
    const index = at.get(id)
    if (listed.has(id) || index === undefined || index <= turnStart) continue
    const kept = messages[index]!.blocks.filter(fromSubagent)
    if (kept.length === messages[index]!.blocks.length) continue
    messages[index] = { ...messages[index]!, blocks: kept }
    changed = true
  }
  return { messages, changed, resumed }
}
