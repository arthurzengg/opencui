import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import * as vscode from "vscode"
import { ConversationManager } from "../../src/chat/conversation-manager"
import {
  ACTIVE_CONVERSATION_KEY,
  CONVERSATION_INDEX_KEY,
  MESSAGES_PER_CHUNK,
  type StoredConversation,
} from "../../src/chat/conversation-store"

type Store = Map<string, unknown>

const fsFiles = (vscode as unknown as { __fsFiles: Map<string, Uint8Array> }).__fsFiles
let storageCounter = 0

function fakeContext() {
  const storage = `/test-persist-${++storageCounter}`
  const store: Store = new Map()
  const update = vi.fn((key: string, value: unknown) => {
    if (value === undefined) store.delete(key)
    else store.set(key, value)
    return Promise.resolve()
  })
  const workspaceState = {
    get: <T>(key: string, def?: T): T => (store.has(key) ? (store.get(key) as T) : (def as T)),
    update,
    keys: () => [...store.keys()],
  }
  return {
    context: { workspaceState, storageUri: vscode.Uri.file(storage) } as never,
    store,
    update,
    storage,
  }
}

type Snapshot = Parameters<ConversationManager["saveActiveSnapshot"]>[0]

// Cumulative assistant messages m0..m{n-1}, simulating a growing stream.
function snap(count: number, pending = false): Snapshot {
  const messages = Array.from({ length: count }, (_, i) => ({
    id: `m${i}`,
    role: "assistant",
    blocks: [],
    pending,
  }))
  return { sessionID: "s1", messages, reviewHunks: {} } as unknown as Snapshot
}

function activeMessages(store: Store, storage: string): Array<{ id: string }> {
  const conversations = (store.get(CONVERSATION_INDEX_KEY) ?? []) as StoredConversation[]
  const activeID = store.get(ACTIVE_CONVERSATION_KEY) as string | undefined
  const meta = conversations.find((c) => c.id === activeID) ?? conversations[0]
  if (!meta) return []
  const chunks = Math.ceil(meta.messageCount / MESSAGES_PER_CHUNK)
  const decoder = new TextDecoder()
  const messages: Array<{ id: string }> = []
  for (let index = 0; index < chunks; index++) {
    const bytes = fsFiles.get(`file://${storage}/conversations/${meta.id}/${index}.json`)
    if (!bytes) throw new Error(`missing chunk ${index}`)
    messages.push(...(JSON.parse(decoder.decode(bytes)) as Array<{ id: string }>))
  }
  return messages.slice(0, meta.messageCount)
}

function stored(id: string): StoredConversation {
  return { id, title: id, createdAt: 1, updatedAt: 1, messageCount: 0 }
}

describe("ConversationManager debounced persistence", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(vscode.workspace.fs.writeFile).mockClear()
    vi.mocked(vscode.workspace.fs.rename).mockClear()
  })
  afterEach(() => vi.useRealTimers())

  it("constructing the manager does not write to disk", () => {
    const { context, update } = fakeContext()
    new ConversationManager(context)
    expect(update).not.toHaveBeenCalled()
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled()
  })

  it("coalesces rapid schedulePersist calls into a single write of the latest state", async () => {
    const { context, store, update, storage } = fakeContext()
    const manager = new ConversationManager(context)

    for (let i = 1; i <= 50; i++) {
      manager.saveActiveSnapshot(snap(i))
      manager.schedulePersist()
    }
    // Nothing hits disk until the debounce window elapses.
    expect(update).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1000)

    // The first persist writes both keys: construction added a conversation
    // and made it active, so both changed since they were read.
    expect(update).toHaveBeenCalledTimes(2)
    // The single coalesced write holds the latest state, not a stale prefix.
    const messages = activeMessages(store, storage)
    expect(messages).toHaveLength(50)
    expect(messages.at(-1)!.id).toBe("m49")
  })

  it("flushPersist writes immediately and cancels the pending timer", async () => {
    const { context, update } = fakeContext()
    const manager = new ConversationManager(context)

    manager.saveActiveSnapshot(snap(1))
    manager.schedulePersist()
    await manager.flushPersist()
    expect(update).toHaveBeenCalledTimes(2) // wrote synchronously, no timer wait

    update.mockClear()
    await vi.advanceTimersByTimeAsync(1000)
    expect(update).not.toHaveBeenCalled() // the pending timer was cancelled by the flush
  })

  it("a timer firing after dispose is a no-op", async () => {
    const { context, update } = fakeContext()
    const manager = new ConversationManager(context)

    manager.saveActiveSnapshot(snap(1))
    manager.schedulePersist()
    manager.dispose()
    await vi.advanceTimersByTimeAsync(1000)
    expect(update).not.toHaveBeenCalled()
  })

  it("a re-schedule mid-window does not push the 1 s deadline out", async () => {
    const { context, update } = fakeContext()
    const manager = new ConversationManager(context)

    manager.saveActiveSnapshot(snap(1))
    manager.schedulePersist()
    await vi.advanceTimersByTimeAsync(700)
    manager.saveActiveSnapshot(snap(2))
    manager.schedulePersist() // non-resetting: must not delay the original deadline
    expect(update).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(300) // now 1 s after the first schedule
    expect(update).toHaveBeenCalledTimes(2)
  })

  it("a lifecycle flush after a stream persists the final transcript; reload re-stamps pending:false", async () => {
    const { context } = fakeContext()
    const manager = new ConversationManager(context)

    for (let i = 1; i <= 5; i++) {
      manager.saveActiveSnapshot(snap(i, true)) // streaming snapshots are pending
      manager.schedulePersist()
    }
    await manager.flushPersist() // stands in for the sessionIdle / boundary flush

    // A fresh manager must load the chunks before restoring.
    const reloaded = new ConversationManager(context)
    await reloaded.load()
    const restored = reloaded.loadActiveSnapshot()
    expect(restored.messages.map((m) => m.id)).toEqual(["m0", "m1", "m2", "m3", "m4"])
    expect(restored.messages.every((m) => m.pending === false)).toBe(true)
  })
})

// Every workspaceState.update reserializes the whole memento, so persist()
// writes a key only when its value changed since it was last read or written
// (#599).
describe("ConversationManager persist writes only changed keys", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(vscode.workspace.fs.writeFile).mockClear()
    vi.mocked(vscode.workspace.fs.rename).mockClear()
  })
  afterEach(() => vi.useRealTimers())

  function writtenKeys(update: ReturnType<typeof fakeContext>["update"]) {
    return update.mock.calls.map((c) => c[0])
  }

  it("a stream costs one write per tick once the active id is on disk", async () => {
    const { context, update } = fakeContext()
    const manager = new ConversationManager(context)
    await manager.flushPersist()
    update.mockClear()

    for (let i = 1; i <= 10; i++) {
      manager.saveActiveSnapshot(snap(i))
      manager.schedulePersist()
    }
    await vi.advanceTimersByTimeAsync(1000)
    expect(writtenKeys(update)).toEqual([CONVERSATION_INDEX_KEY])
  })

  it("a flush with nothing changed writes nothing", async () => {
    const { context, update } = fakeContext()
    const manager = new ConversationManager(context)
    await manager.flushPersist()
    update.mockClear()
    vi.mocked(vscode.workspace.fs.writeFile).mockClear()

    await manager.flushPersist()
    expect(update).not.toHaveBeenCalled()
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled()
  })

  it("constructing over an intact store makes the first persist a no-op", async () => {
    const { context, store, update } = fakeContext()
    store.set(CONVERSATION_INDEX_KEY, [stored("c1"), stored("c2")])
    store.set(ACTIVE_CONVERSATION_KEY, "c1")
    const manager = new ConversationManager(context)

    await manager.persist()
    expect(update).not.toHaveBeenCalled()
  })

  it("only the active id is written when only it changed", async () => {
    const { context, store, update } = fakeContext()
    store.set(CONVERSATION_INDEX_KEY, [stored("c1"), stored("c2")])
    store.set(ACTIVE_CONVERSATION_KEY, "c1")
    const manager = new ConversationManager(context)

    manager.setActiveID("c2")
    await manager.flushPersist()
    expect(update.mock.calls).toEqual([[ACTIVE_CONVERSATION_KEY, "c2"]])

    // A stale stored id is corrected on the first persist the same way.
    const other = fakeContext()
    other.store.set(CONVERSATION_INDEX_KEY, [stored("c1")])
    other.store.set(ACTIVE_CONVERSATION_KEY, "gone")
    await new ConversationManager(other.context).persist()
    expect(other.update.mock.calls).toEqual([[ACTIVE_CONVERSATION_KEY, "c1"]])
  })

  it("a rejected write is retried by the next persist", async () => {
    const { context, store, update } = fakeContext()
    const manager = new ConversationManager(context)
    update.mockRejectedValueOnce(new Error("disk"))

    await expect(manager.persist()).rejects.toThrow("disk")
    expect(store.has(CONVERSATION_INDEX_KEY)).toBe(false)

    await manager.persist()
    expect(store.has(CONVERSATION_INDEX_KEY)).toBe(true)
    expect(store.get(ACTIVE_CONVERSATION_KEY)).toBe(manager.getActiveID())
  })
})
