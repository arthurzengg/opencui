import * as vscode from "vscode"
import type { Selection } from "../preferences"
import type { ChatMessage, ConversationMention, ConversationSummary, ReviewHunkState } from "../protocol"
import type { Spend } from "./session-cost"

/** Legacy/full conversations key; file-backed metadata uses its own key so a downgrade doesn't crash. */
export const CONVERSATIONS_KEY = "opencui.conversations"
export const CONVERSATION_INDEX_KEY = "opencui.conversationIndex"
export const ACTIVE_CONVERSATION_KEY = "opencui.activeConversation"
export const MIGRATED_TO_WORKSPACE_KEY = "opencui.migratedToWorkspaceState"

export type SavedConversation = ConversationSummary & {
  createdAt: number
  sessionID?: string
  messages: ChatMessage[]
  reviewHunks?: Record<string, ReviewHunkState>
  /** What the conversation has spent, kept so that a removed turn stays counted (#792). */
  spend?: Spend
  /** The model, effort and agent of its last prompt, or picked in it since (#887). */
  selection?: Selection
}

/**
 * What workspaceState keeps per conversation once transcripts live in the
 * storage directory. The messages themselves are chunked into files so a
 * streaming tick rewrites only the chunk holding the message that changed.
 */
export type StoredConversation = Omit<SavedConversation, "messages"> & {
  messageCount: number
}

export const MESSAGES_PER_CHUNK = 16

export function toStoredConversation(
  conversation: SavedConversation,
  messageCount: number,
): StoredConversation {
  return {
    id: conversation.id,
    title: conversation.title,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
    ...(conversation.sessionID !== undefined ? { sessionID: conversation.sessionID } : {}),
    ...(conversation.reviewHunks !== undefined ? { reviewHunks: conversation.reviewHunks } : {}),
    ...(conversation.spend !== undefined ? { spend: conversation.spend } : {}),
    ...(conversation.selection !== undefined ? { selection: conversation.selection } : {}),
    messageCount,
  }
}

/**
 * Disk home for conversation transcripts:
 * `<storage>/conversations/<id>/<chunk>.json`, each chunk an array of
 * MESSAGES_PER_CHUNK messages. workspaceState keeps only the metadata, so a
 * streaming persist no longer reserializes the entire conversation history
 * through VS Code's memento/main-process path (and rewrites only the chunk
 * whose message changed, not every conversation in the workspace).
 */
export class ConversationFileStore {
  private readonly dir?: vscode.Uri
  private readonly ensuredDirs = new Set<string>()

  constructor(base: vscode.Uri | undefined) {
    this.dir = base ? vscode.Uri.joinPath(base, "conversations") : undefined
  }

  private conversationDir(id: string): vscode.Uri | undefined {
    if (!this.dir || !/^[A-Za-z0-9_-]+$/.test(id)) return undefined
    return vscode.Uri.joinPath(this.dir, id)
  }

  private chunkUri(id: string, index: number): vscode.Uri | undefined {
    const dir = this.conversationDir(id)
    return dir ? vscode.Uri.joinPath(dir, `${index}.json`) : undefined
  }

  chunkCount(messageCount: number): number {
    return Math.ceil(Math.max(0, messageCount) / MESSAGES_PER_CHUNK)
  }

  async readMessages(id: string, count: number): Promise<ChatMessage[] | undefined> {
    if (!this.dir) return undefined
    const dir = this.conversationDir(id)
    if (!dir) return undefined
    // A chat saved as empty is empty, whatever its folder still holds (#875).
    if (count === 0) return []
    let entries: Array<[string, unknown]>
    try {
      entries = await vscode.workspace.fs.readDirectory(dir)
    } catch {
      return undefined
    }
    const indices = entries
      .map(([name]) => /^(\d+)\.json$/.exec(name))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => Number(match[1]))
      .sort((a, b) => a - b)
    // The count says there are messages, so no files means the transcript
    // disappeared: fail the load instead of treating the chat as empty.
    if (indices[0] !== 0) return undefined
    const decoder = new TextDecoder()
    const messages: ChatMessage[] = []
    let expected = 0
    for (const index of indices) {
      // A shortened chat's count is saved before its old chunk files are
      // deleted, and a failed delete is not retried: once the chunks read add
      // up to the count the chat ends, and a file past that was left behind
      // (#875). The price: a chat that grew from exactly that many messages
      // in a save whose count did not land reads as it was before the save.
      if (messages.length === count) break
      if (index !== expected) return undefined
      expected++
      let result: unknown
      try {
        const uri = this.chunkUri(id, index)!
        const bytes = await vscode.workspace.fs.readFile(uri)
        result = JSON.parse(decoder.decode(bytes)) as unknown
      } catch {
        return undefined
      }
      if (!Array.isArray(result)) return undefined
      messages.push(...(result as ChatMessage[]))
      // A short chunk is where an interrupted save cut the conversation;
      // chunks past it are leftovers from the previous, longer version.
      if (result.length < MESSAGES_PER_CHUNK) break
    }
    return messages
  }

  async writeChunk(id: string, index: number, messages: ChatMessage[]): Promise<void> {
    const dir = this.conversationDir(id)
    const uri = this.chunkUri(id, index)
    if (!dir || !uri) return
    if (!this.ensuredDirs.has(id)) {
      await vscode.workspace.fs.createDirectory(dir)
      this.ensuredDirs.add(id)
    }
    const payload = JSON.stringify(messages.map(stripAttachmentDataFromMessage))
    const temp = vscode.Uri.joinPath(dir, `${index}.json.tmp`)
    try {
      await vscode.workspace.fs.writeFile(temp, new TextEncoder().encode(payload))
      await vscode.workspace.fs.rename(temp, uri, { overwrite: true })
    } catch (e) {
      try {
        await vscode.workspace.fs.delete(temp)
      } catch {
        // Best-effort cleanup; the target chunk remains intact.
      }
      throw e
    }
  }

  async deleteChunk(id: string, index: number): Promise<void> {
    const uri = this.chunkUri(id, index)
    if (!uri) return
    try {
      await vscode.workspace.fs.delete(uri)
    } catch {
      // Already gone (or storage unavailable) — GC is best-effort.
    }
  }

  async deleteChunks(id: string, chunks: number): Promise<void> {
    for (let index = 0; index < chunks; index++) await this.deleteChunk(id, index)
    const dir = this.conversationDir(id)
    if (!dir) return
    try {
      await vscode.workspace.fs.delete(dir, { recursive: true })
    } catch {
      // The directory may be left with no chunk files; that is harmless.
    }
  }
}

/**
 * Messages persisted before conversation mentions carried their chip label
 * stored a bare conversation-id array; the label was re-derived from the text
 * by position at edit time — the exact inference the pair shape removes.
 * Normalize a legacy array by zipping ids with the `@chat:` tokens in text
 * order (the same pairing the old edit flow computed), so old data behaves as
 * it always did while everything written from now on carries exact pairs.
 * Ids beyond the labels found in the text are dropped: with no label they
 * could never match a chip, so they contributed nothing before either.
 */
export function normalizeConversationMentions(message: ChatMessage): ChatMessage {
  const raw = message.conversationMentions as unknown
  if (!Array.isArray(raw) || raw.length === 0) return message
  if (raw.every(isConversationMention)) return message
  const ids = raw.filter((item): item is string => typeof item === "string")
  const textBlock = message.blocks.find((b) => b.type === "text")
  const text = textBlock && textBlock.type === "text" ? textBlock.text : ""
  const labels = Array.from(text.matchAll(/@chat:\S+/g), (match) => match[0].slice(1))
  const pairs: ConversationMention[] = []
  for (const [index, id] of ids.entries()) {
    const label = labels[index]
    if (label) pairs.push({ label, id })
  }
  return { ...message, conversationMentions: pairs.length ? pairs : undefined }
}

function isConversationMention(value: unknown): value is ConversationMention {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { label?: unknown }).label === "string" &&
    typeof (value as { id?: unknown }).id === "string"
  )
}

/**
 * Persistence-boundary strip: attachment blocks whose bytes live in the
 * attachment store (they carry a `storageID`) lose their inline base64
 * `dataUrl` copy before hitting workspaceState. In-memory and wire
 * representations keep the dataUrl for previews; this only shapes what the
 * persisted conversation store serializes. Legacy blocks without a storageID
 * are left untouched — stripping them would lose the only copy of the bytes.
 */
export function stripAttachmentDataFromMessage(message: ChatMessage): ChatMessage {
  const stripBlock = (b: ChatMessage["blocks"][number]) =>
    b.type === "attachment" && b.storageID && b.dataUrl ? { ...b, dataUrl: undefined } : b
  if (!message.blocks.some((b) => b.type === "attachment" && b.storageID && b.dataUrl)) return message
  return { ...message, blocks: message.blocks.map(stripBlock) }
}

export function stripAttachmentDataForPersist(conversations: SavedConversation[]): SavedConversation[] {
  const strip = (m: ChatMessage) => stripAttachmentDataFromMessage(m)
  return conversations.map((c) => {
    if (!c.messages.some((m) => m.blocks.some((b) => b.type === "attachment" && b.storageID && b.dataUrl))) return c
    return { ...c, messages: c.messages.map(strip) }
  })
}

/** All attachment-store references inside a message list (GC bookkeeping). */
export function attachmentStorageIDs(messages: ChatMessage[]): string[] {
  const ids: string[] = []
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.type === "attachment" && b.storageID) ids.push(b.storageID)
    }
  }
  return ids
}

/**
 * Copy freshly-minted storageIDs from a migrated copy of the active
 * conversation onto the live message array, matching by message id + block
 * position. Keeps ChatView's in-memory state in step with the manager after
 * a legacy-attachment migration WITHOUT re-hydrating (which would clobber
 * in-flight message state) and without writing the bytes a second time.
 */
export function adoptStorageIDs(live: ChatMessage[], migrated: ChatMessage[]): ChatMessage[] {
  const byID = new Map(migrated.map((m) => [m.id, m]))
  return live.map((m) => {
    const source = byID.get(m.id)
    if (!source) return m
    let changed = false
    const blocks = m.blocks.map((b, i) => {
      const s = source.blocks[i]
      if (
        b.type === "attachment" && !b.storageID &&
        s?.type === "attachment" && s.storageID
      ) {
        changed = true
        return { ...b, storageID: s.storageID }
      }
      return b
    })
    return changed ? { ...m, blocks } : m
  })
}

/**
 * One-shot copy of conversation data from the legacy global storage into the
 * current workspace's state. Runs once per workspace; subsequent activations
 * see the migrated data already in workspaceState and skip the copy.
 *
 * Existing global storage keys are cleared after the first successful migration
 * so a different workspace doesn't see the same conversations duplicated.
 *
 * Writes are awaited sequentially: if any of the data writes reject (e.g. the
 * workspace storage layer is unavailable), the "migration done" flag is NOT
 * set, so the next activation retries the migration instead of silently
 * declaring it complete with no data persisted.
 */
export async function migrateConversationsToWorkspace(context: vscode.ExtensionContext) {
  if (context.workspaceState.get<boolean>(MIGRATED_TO_WORKSPACE_KEY, false)) return
  const legacy = context.globalState.get<SavedConversation[]>(CONVERSATIONS_KEY)
  if (legacy && legacy.length) {
    const legacyActive = context.globalState.get<string>(ACTIVE_CONVERSATION_KEY)
    // Issue BOTH workspaceState writes before the first await: the caller
    // constructs ConversationManager (which reads both keys synchronously)
    // without awaiting this function, and only the synchronous cache write
    // of an update that has already STARTED is visible to it. Awaiting the
    // conversations write before starting the active-pointer write meant the
    // manager fell back to conversations[0] and persisted that over the
    // legacy pointer — with globalState already cleared, unrecoverably.
    const writes = [context.workspaceState.update(CONVERSATIONS_KEY, legacy)]
    if (legacyActive) writes.push(context.workspaceState.update(ACTIVE_CONVERSATION_KEY, legacyActive))
    await Promise.all(writes)
    await context.globalState.update(CONVERSATIONS_KEY, undefined)
    await context.globalState.update(ACTIVE_CONVERSATION_KEY, undefined)
  }
  await context.workspaceState.update(MIGRATED_TO_WORKSPACE_KEY, true)
}
