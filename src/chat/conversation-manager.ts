import * as vscode from "vscode"
import type { ChatMessage, ConversationSummary, ReviewHunkState } from "../protocol"
import {
  ACTIVE_CONVERSATION_KEY,
  CONVERSATIONS_KEY,
  CONVERSATION_INDEX_KEY,
  ConversationFileStore,
  MESSAGES_PER_CHUNK,
  attachmentStorageIDs,
  normalizeConversationMentions,
  stripAttachmentDataForPersist,
  toStoredConversation,
  type SavedConversation,
  type StoredConversation,
} from "./conversation-store"
import { dataUrlToBytes } from "./attachment-store"
import { trackSpend } from "./session-cost"

/**
 * The slice of ChatView state that gets stamped onto the active
 * conversation every time the chat mutates. ChatView still owns the
 * live `messages` / `reviewHunks` / `sessionID` fields (deeply woven
 * through the reducer + stream handlers); the manager just persists
 * snapshots of them.
 */
export type ActiveSnapshot = {
  sessionID?: string
  messages: ChatMessage[]
  reviewHunks: Record<string, ReviewHunkState>
}

/**
 * Debounce window for the streaming hot path's memento writes. Turn end and
 * every conversation boundary flush explicitly, so this only bounds what a
 * hard crash mid-stream loses; each write reserializes the whole extension
 * memento, so the window is kept coarse (#599).
 */
const PERSIST_DEBOUNCE_MS = 1000

type PersistedEntry = SavedConversation | StoredConversation

function isLegacyConversation(entry: PersistedEntry): entry is SavedConversation {
  return Array.isArray((entry as SavedConversation).messages)
}

/** Normalize a stored message without copying one that is already settled. */
function viewMessage(message: ChatMessage): ChatMessage {
  const normalized = normalizeConversationMentions(message)
  if (normalized === message && !message.pending) return message
  return { ...normalized, pending: false }
}

/**
 * Workspace-state-backed list of saved conversations. Owns the
 * conversation array, the active-conversation-id pointer, and the
 * persistence layer. ChatView delegates CRUD / persistence here; the
 * orchestration around a conversation transition (session teardown,
 * subscription abort, task-store reset) stays on ChatView because it
 * spans multiple subsystems.
 */
export class ConversationManager {
  private conversations: SavedConversation[]
  private activeID: string
  /**
   * What workspaceState last read or wrote for each key. Kept for the
   * storage-less fallback where messages still live in workspaceState.
   */
  private persistedConversations: SavedConversation[] | undefined
  private persistedActiveID: string
  private pendingPersist?: ReturnType<typeof setTimeout>
  private disposed = false
  private readonly files?: ConversationFileStore
  /** Metadata snapshot last written to workspaceState (file-backed mode). */
  private persistedMetadataJSON?: string
  private loadedMessages = new Set<string>()
  private failedLoads = new Set<string>()
  private messageCounts = new Map<string, number>()
  private persistedMessages = new Map<string, ChatMessage[]>()
  private persistedChunks = new Map<string, number>()
  private removedChunks = new Map<string, number>()
  private legacyConversationsToClear = false
  private persistTail: Promise<void> = Promise.resolve()

  constructor(private context: vscode.ExtensionContext) {
    const base = context.storageUri ?? context.globalStorageUri
    this.files = base ? new ConversationFileStore(base) : undefined
    const storedIndex = context.workspaceState.get<PersistedEntry[]>(CONVERSATION_INDEX_KEY)
    const legacyStored = context.workspaceState.get<PersistedEntry[]>(CONVERSATIONS_KEY)
    let stored = storedIndex ?? legacyStored
    let mergedLegacyExtras = false
    if (storedIndex !== undefined && legacyStored?.length) {
      // A downgraded build keeps writing to the legacy key. Bring over
      // conversations it created (or touched) that the index does not know.
      const known = new Set(storedIndex.map((entry) => entry.id))
      const extras = legacyStored.filter((entry) => !known.has(entry.id))
      if (extras.length) {
        stored = [...storedIndex, ...extras]
        mergedLegacyExtras = true
      }
    }
    this.legacyConversationsToClear = legacyStored !== undefined
    this.activeID = context.workspaceState.get<string>(ACTIVE_CONVERSATION_KEY) ?? ""
    this.persistedActiveID = this.activeID

    if (!this.files) {
      const legacy = legacyStored as SavedConversation[] | undefined
      this.conversations = legacy ?? []
      this.persistedConversations = legacy
    } else {
      let sawLegacy = false
      this.conversations = (stored ?? []).map((entry) => {
        if (isLegacyConversation(entry)) {
          sawLegacy = true
          this.loadedMessages.add(entry.id)
          this.messageCounts.set(entry.id, entry.messages.length)
          return entry
        }
        this.messageCounts.set(entry.id, entry.messageCount)
        return { ...entry, messages: [] } as SavedConversation
      })
      this.persistedMetadataJSON =
        sawLegacy || storedIndex === undefined || mergedLegacyExtras
          ? undefined
          : JSON.stringify(
              this.conversations.map((c) =>
                toStoredConversation(c, this.messageCounts.get(c.id) ?? 0),
              ),
            )
    }

    if (!this.conversations.length) this.add("New conversation")
    if (!this.conversations.some((c) => c.id === this.activeID)) {
      this.activeID = this.conversations[0]!.id
    }
  }

  /**
   * Load the transcripts stored as conversation chunks. New-format metadata
   * carries no messages, so ChatView awaits this before the first restore.
   * Legacy records already carry their messages in workspaceState and are
   * migrated to chunk files on the next persist.
   */
  async load(): Promise<void> {
    const files = this.files
    if (!files) return
    const ids = this.conversations.map((c) => c.id)
    await Promise.all(
      ids.map(async (id) => {
        if (this.loadedMessages.has(id)) return
        const count = this.messageCounts.get(id) ?? 0
        const loaded = await files.readMessages(id, count)
        if (!loaded) {
          this.failedLoads.add(id)
          return
        }
        const current = this.conversations.find((c) => c.id === id)
        if (!current || this.loadedMessages.has(id)) return
        const messages = loaded.map(viewMessage)
        current.messages = messages
        this.loadedMessages.add(id)
        this.failedLoads.delete(id)
        this.persistedMessages.set(id, messages)
        this.persistedChunks.set(
          id,
          Math.max(files.chunkCount(messages.length), files.chunkCount(count)),
        )
        this.messageCounts.set(id, messages.length)
      }),
    )
  }

  /** Titles of conversations whose transcript chunks could not be read. */
  failedLoadTitles(): string[] {
    return [...this.failedLoads].map(
      (id) => this.conversations.find((c) => c.id === id)?.title ?? id,
    )
  }

  getActiveID(): string {
    return this.activeID
  }

  setActiveID(id: string) {
    this.activeID = id
  }

  /**
   * Prepend a new conversation with a fresh id + timestamp.
   */
  add(title: string): SavedConversation {
    const now = Date.now()
    const conversation: SavedConversation = {
      id: `conv_${now}_${Math.random().toString(36).slice(2)}`,
      title,
      createdAt: now,
      updatedAt: now,
      messages: [],
      reviewHunks: {},
    }
    this.conversations = [conversation, ...this.conversations]
    if (this.files) {
      this.loadedMessages.add(conversation.id)
      this.messageCounts.set(conversation.id, 0)
    }
    return conversation
  }

  /**
   * Whether a conversation is an untouched "New conversation": still the
   * default title with no messages. Such a chat is a reuse candidate for the
   * New-chat action.
   */
  private isUntouchedNew(c: SavedConversation): boolean {
    return c.title === "New conversation" && c.messages.length === 0
  }

  /**
   * Backing for the New-chat action ("+" / "+ New chat"). If an untouched
   * "New conversation" already exists anywhere in the list — not just as the
   * active chat — reuse it: bump its created/updated time and move it to the
   * front (`reused: true`) instead of stacking a second identical empty
   * chat. The active conversation is preferred when several qualify (legacy
   * duplicates). Otherwise add a fresh one (`reused: false`).
   */
  addOrReuseEmpty(title: string): { conversation: SavedConversation; reused: boolean } {
    const active = this.conversations.find((c) => c.id === this.activeID)
    const candidate =
      active && this.isUntouchedNew(active)
        ? active
        : this.conversations.find((c) => this.isUntouchedNew(c))
    if (candidate) {
      const now = Date.now()
      // Like a new conversation, a reused one starts from the last pick (#887).
      const refreshed: SavedConversation = { ...candidate, createdAt: now, updatedAt: now, selection: undefined }
      this.conversations = [refreshed, ...this.conversations.filter((c) => c.id !== refreshed.id)]
      return { conversation: refreshed, reused: true }
    }
    return { conversation: this.add(title), reused: false }
  }

  getMessages(id: string): ChatMessage[] | undefined {
    const conv = this.conversations.find((c) => c.id === id)
    if (!conv) return undefined
    return conv.messages.map((m) => normalizeConversationMentions({ ...m, pending: false }))
  }

  getTitle(id: string): string | undefined {
    return this.conversations.find((c) => c.id === id)?.title
  }

  /** Backend session IDs already bound to a saved conversation. */
  boundSessionIDs(): Set<string> {
    const ids = new Set<string>()
    for (const c of this.conversations) if (c.sessionID) ids.add(c.sessionID)
    return ids
  }

  /** The saved conversation bound to a backend session, if any. */
  findBySessionID(sessionID: string): string | undefined {
    return this.conversations.find((c) => c.sessionID === sessionID)?.id
  }

  /** The backend session a saved conversation is bound to, if any. */
  sessionIDOf(id: string): string | undefined {
    return this.conversations.find((c) => c.id === id)?.sessionID
  }

  summaries(): ConversationSummary[] {
    return this.conversations
      .map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /**
   * Resolve the active SavedConversation, creating a fresh one on the
   * spot if the active id points at nothing (defensive — should only
   * happen on first launch or after corruption).
   */
  active(): SavedConversation {
    const conversation = this.conversations.find((c) => c.id === this.activeID)
    if (conversation) return conversation
    const created = this.add("New conversation")
    this.activeID = created.id
    return created
  }

  /**
   * Hydrate the persisted snapshot for the active conversation. Used at
   * startup and after `setActiveID` to repopulate ChatView's in-memory
   * state. Messages have `pending: false` re-stamped because we never
   * persist a half-streamed turn as still-pending.
   */
  loadActiveSnapshot(): ActiveSnapshot {
    const c = this.active()
    return {
      sessionID: c.sessionID,
      messages: c.messages.map(viewMessage),
      reviewHunks: c.reviewHunks ?? {},
    }
  }

  /** A new name is not activity: the date and the place in the list stay (#760). */
  rename(id: string, title: string): void {
    const nextTitle = title.replace(/\s+/g, " ").trim().slice(0, 80)
    if (!nextTitle) return
    this.conversations = this.conversations.map((c) => (c.id === id ? { ...c, title: nextTitle } : c))
  }

  /**
   * Remove a conversation from the list. If the list would become empty
   * we add a fresh "New conversation" so the picker always has at least
   * one entry. Does NOT trigger any session/subscription teardown; the
   * caller is responsible for that when the removed id was active.
   */
  remove(id: string): void {
    if (this.files) {
      const chunks =
        this.persistedChunks.get(id) ??
        Math.ceil((this.messageCounts.get(id) ?? 0) / MESSAGES_PER_CHUNK)
      this.removedChunks.set(id, chunks)
      this.loadedMessages.delete(id)
      this.failedLoads.delete(id)
      this.messageCounts.delete(id)
      this.persistedMessages.delete(id)
      this.persistedChunks.delete(id)
    }
    this.conversations = this.conversations.filter((c) => c.id !== id)
    if (!this.conversations.length) this.add("New conversation")
  }

  /**
   * Records what the server accounts for now and returns what the
   * conversation has spent, the turns removed since included (#792). The
   * record keeps its place in the list: a refresh is not activity.
   */
  trackSpend(id: string, counted: number): number {
    const conversation = this.conversations.find((c) => c.id === id)
    if (!conversation) return counted
    const spend = trackSpend(conversation.spend, counted)
    if (spend.counted !== conversation.spend?.counted || spend.removed !== conversation.spend?.removed) {
      this.conversations = this.conversations.map((c) => (c.id === id ? { ...c, spend } : c))
      this.schedulePersist()
    }
    return spend.counted + spend.removed
  }

  updateActive(fn: (c: SavedConversation) => SavedConversation): void {
    const previous = this.active()
    const next = fn(previous)
    if (this.files && next.messages !== previous.messages && this.loadedMessages.has(next.id)) {
      this.messageCounts.set(next.id, next.messages.length)
    }
    this.conversations = [next, ...this.conversations.filter((c) => c.id !== next.id)]
  }

  /**
   * Convenience wrapper for the common "save current chat state" case
   * called from many sites in ChatView.
   */
  saveActiveSnapshot(snapshot: ActiveSnapshot): void {
    this.updateActive((c) => ({
      ...c,
      sessionID: snapshot.sessionID,
      messages: snapshot.messages,
      reviewHunks: snapshot.reviewHunks,
      updatedAt: Date.now(),
    }))
  }

  /**
   * If the active conversation still has the default title and is on
   * its first turn, derive a new title from the user's prompt. Returns
   * true if the title was actually updated so the caller knows to
   * re-post the conversations list to the webview.
   */
  updateTitleFromPrompt(text: string, messageCount: number): boolean {
    const conversation = this.active()
    if (conversation.title !== "New conversation" || messageCount > 1) return false
    const title = text.replace(/\s+/g, " ").trim().slice(0, 64) || "New conversation"
    this.updateActive((c) => ({ ...c, title }))
    return true
  }

  /**
   * Every workspaceState.update reserializes the extension's whole memento,
   * every key included, so a key is written only when its value changed
   * since it was last read or written. A stream then costs one write per
   * tick instead of two, and a flush with nothing new writes nothing. The
   * marker moves only after the write resolved, so a rejected write is
   * retried by the next persist (#599).
   */
  persist(): Promise<void> {
    const run = this.persistTail.then(() => this.persistNow())
    this.persistTail = run.catch(() => {})
    return run
  }

  private async persistNow(): Promise<void> {
    if (!this.files) {
      await this.persistInWorkspaceState()
      return
    }
    const files = this.files
    const writes: Promise<void>[] = []
    const counts = new Map<string, number>()
    const plans: Array<{ id: string; messages: ChatMessage[]; chunks: number; stale: number[] }> = []
    for (const conversation of this.conversations) {
      if (!this.loadedMessages.has(conversation.id)) {
        counts.set(conversation.id, this.messageCounts.get(conversation.id) ?? 0)
        continue
      }
      const messages = conversation.messages
      counts.set(conversation.id, messages.length)
      const chunks = files.chunkCount(messages.length)
      const previous = this.persistedMessages.get(conversation.id)
      const previousChunks =
        this.persistedChunks.get(conversation.id) ?? (previous ? files.chunkCount(previous.length) : 0)
      if (previous !== messages) {
        const previousLength = previous?.length ?? 0
        for (let index = 0; index < chunks; index++) {
          const start = index * MESSAGES_PER_CHUNK
          const end = Math.min(start + MESSAGES_PER_CHUNK, messages.length)
          const previousEnd = Math.min(start + MESSAGES_PER_CHUNK, previousLength)
          let same = previous !== undefined && end === previousEnd
          if (same) {
            for (let i = start; i < end; i++) {
              if (previous![i] !== messages[i]) {
                same = false
                break
              }
            }
          }
          if (!same) writes.push(files.writeChunk(conversation.id, index, messages.slice(start, end)))
        }
      }
      const stale: number[] = []
      for (let index = chunks; index < previousChunks; index++) stale.push(index)
      plans.push({ id: conversation.id, messages, chunks, stale })
    }
    if (writes.length) await Promise.all(writes)

    const metadata = this.conversations.map((c) =>
      toStoredConversation(c, counts.get(c.id) ?? 0),
    )
    const metadataJSON = JSON.stringify(metadata)
    if (metadataJSON !== this.persistedMetadataJSON) {
      await this.context.workspaceState.update(CONVERSATION_INDEX_KEY, metadata)
      this.persistedMetadataJSON = metadataJSON
    }
    const activeID = this.activeID
    if (activeID !== this.persistedActiveID) {
      await this.context.workspaceState.update(ACTIVE_CONVERSATION_KEY, activeID)
      this.persistedActiveID = activeID
    }
    if (this.legacyConversationsToClear) {
      await this.context.workspaceState.update(CONVERSATIONS_KEY, undefined)
      this.legacyConversationsToClear = false
    }

    // Delete stale chunks only after the new metadata is durable: if the
    // metadata write fails, the old count still names chunks that exist.
    for (const plan of plans) {
      for (const index of plan.stale) await files.deleteChunk(plan.id, index)
      this.persistedMessages.set(plan.id, plan.messages)
      this.persistedChunks.set(plan.id, plan.chunks)
      this.messageCounts.set(plan.id, plan.messages.length)
    }
    for (const [id, chunks] of this.removedChunks) await files.deleteChunks(id, chunks)
    this.removedChunks.clear()
  }

  private async persistInWorkspaceState(): Promise<void> {
    const conversations = this.conversations
    if (conversations !== this.persistedConversations) {
      // Store-backed attachments persist as a storageID reference only; the
      // inline base64 stays in memory for previews but never reaches
      // workspaceState (it's what made streaming persists cost ~100 ms+).
      await this.context.workspaceState.update(
        CONVERSATIONS_KEY,
        stripAttachmentDataForPersist(conversations),
      )
      this.persistedConversations = conversations
    }
    const activeID = this.activeID
    if (activeID !== this.persistedActiveID) {
      await this.context.workspaceState.update(ACTIVE_CONVERSATION_KEY, activeID)
      this.persistedActiveID = activeID
    }
  }

  /**
   * One-shot legacy migration: move inline base64 attachments (persisted
   * before the attachment store existed) onto disk via `save`, stamping the
   * resulting storageID onto each block. The dataUrl is kept in memory —
   * `persist()` strips it now that a storageID exists. Blocks whose save
   * fails are left untouched and keep working the legacy way.
   */
  async migrateAttachments(save: (bytes: Uint8Array) => Promise<string | undefined>): Promise<boolean> {
    let changed = false
    const next: SavedConversation[] = []
    for (const conversation of this.conversations) {
      let conversationChanged = false
      const messages: SavedConversation["messages"] = []
      for (const message of conversation.messages) {
        let messageChanged = false
        const blocks = [...message.blocks]
        for (let i = 0; i < blocks.length; i++) {
          const block = blocks[i]!
          if (block.type !== "attachment" || block.storageID || !block.dataUrl) continue
          const bytes = dataUrlToBytes(block.dataUrl)
          if (!bytes) continue
          const storageID = await save(bytes)
          if (!storageID) continue
          blocks[i] = { ...block, storageID }
          messageChanged = true
        }
        messages.push(messageChanged ? { ...message, blocks } : message)
        if (messageChanged) conversationChanged = true
      }
      next.push(conversationChanged ? { ...conversation, messages } : conversation)
      if (conversationChanged) changed = true
    }
    if (changed) this.conversations = next
    return changed
  }

  /** Attachment-store references held by one conversation (delete-time GC). */
  storageIDs(id: string): string[] {
    const conversation = this.conversations.find((c) => c.id === id)
    return conversation ? attachmentStorageIDs(conversation.messages) : []
  }

  /** Attachment-store references held by every remaining conversation. */
  allStorageIDs(): Set<string> {
    const ids = new Set<string>()
    for (const conversation of this.conversations) {
      for (const id of attachmentStorageIDs(conversation.messages)) ids.add(id)
    }
    return ids
  }

  /**
   * Debounced disk write for the streaming hot path. `saveActiveSnapshot`
   * already updated the in-memory state synchronously, so this only
   * coalesces the expensive workspaceState serialization. Non-resetting
   * trailing edge: an already-pending timer is left to fire rather than
   * pushed back, so inter-write latency stays capped at PERSIST_DEBOUNCE_MS
   * even through an unbroken token stream — and `persist()` always writes
   * the latest `this.conversations`, so a late-firing timer is never stale.
   */
  schedulePersist(): void {
    if (this.disposed || this.pendingPersist) return
    this.pendingPersist = setTimeout(() => {
      this.pendingPersist = undefined
      if (this.disposed) return
      void this.persist()
    }, PERSIST_DEBOUNCE_MS)
  }

  /**
   * Cancel any pending debounced write and persist the latest state now.
   * Called at every conversation boundary, at turn end, and on shutdown so
   * a debounced tail is never lost.
   */
  async flushPersist(): Promise<void> {
    this.clearPending()
    await this.persist()
  }

  private clearPending(): void {
    if (this.pendingPersist) {
      clearTimeout(this.pendingPersist)
      this.pendingPersist = undefined
    }
  }

  /**
   * Stop accepting debounced writes. Guards against a stray timer firing
   * after the owning ChatView (and its context) is torn down. Callers that
   * need the tail on disk must `flushPersist()` first.
   */
  dispose(): void {
    this.disposed = true
    this.clearPending()
  }
}
