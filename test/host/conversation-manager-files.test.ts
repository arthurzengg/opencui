import { describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"
import { ConversationManager } from "../../src/chat/conversation-manager"
import {
  ACTIVE_CONVERSATION_KEY,
  CONVERSATIONS_KEY,
  CONVERSATION_INDEX_KEY,
  MESSAGES_PER_CHUNK,
  type SavedConversation,
  type StoredConversation,
} from "../../src/chat/conversation-store"

const fsFiles = (vscode as unknown as { __fsFiles: Map<string, Uint8Array> }).__fsFiles

function fakeContext(storageBase: string, seed: Map<string, unknown> = new Map()) {
  const workspaceState = {
    get: <T,>(key: string, def?: T): T => (seed.has(key) ? (seed.get(key) as T) : (def as T)),
    update: vi.fn((key: string, value: unknown) => {
      if (value === undefined) seed.delete(key)
      else seed.set(key, value)
      return Promise.resolve()
    }),
    keys: () => [...seed.keys()],
  }
  return {
    context: {
      workspaceState,
      storageUri: vscode.Uri.file(storageBase),
    } as never,
    workspaceState,
    seed,
  }
}

function clearStorage(storageBase: string) {
  const prefix = `file://${storageBase}/conversations/`
  for (const key of [...fsFiles.keys()]) if (key.startsWith(prefix)) fsFiles.delete(key)
}

function snap(messages: SavedConversation["messages"]) {
  return { sessionID: "s1", messages, reviewHunks: {} }
}

function message(id: string, text = id, payload = ""): SavedConversation["messages"][number] {
  return {
    id,
    role: "assistant",
    blocks: [{ type: "text", text: payload || text }],
  }
}

function chunkKey(storageBase: string, id: string, index: number) {
  return `file://${storageBase}/conversations/${id}/${index}.json`
}

function readChunk(storageBase: string, id: string, index: number) {
  const bytes = fsFiles.get(chunkKey(storageBase, id, index))
  return bytes ? (JSON.parse(new TextDecoder().decode(bytes)) as SavedConversation["messages"]) : undefined
}

describe("ConversationManager file-backed transcripts", () => {
  it("keeps metadata in workspaceState and chunks messages on disk, then reloads them", async () => {
    const storage = "/test-conv-files/reload"
    clearStorage(storage)
    const { context, seed, workspaceState } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const id = manager.getActiveID()
    const messages = Array.from({ length: MESSAGES_PER_CHUNK + 3 }, (_, i) => message(`m${i}`, `text ${i}`))
    manager.saveActiveSnapshot(snap(messages))
    await manager.flushPersist()

    const stored = seed.get(CONVERSATION_INDEX_KEY) as StoredConversation[]
    const meta = stored.find((c) => c.id === id)!
    expect(meta.messageCount).toBe(messages.length)
    expect("messages" in meta).toBe(false)
    expect(seed.has(CONVERSATIONS_KEY)).toBe(false)
    expect(readChunk(storage, id, 0)).toEqual(messages.slice(0, MESSAGES_PER_CHUNK))
    expect(readChunk(storage, id, 1)).toEqual(messages.slice(MESSAGES_PER_CHUNK))
    expect(workspaceState.update).toHaveBeenCalled()

    const reloaded = new ConversationManager(context)
    await reloaded.load()
    expect(reloaded.loadActiveSnapshot().messages.map((m) => m.id)).toEqual(messages.map((m) => m.id))
  })

  it("rewrites only the chunk holding the changed message while streaming", async () => {
    const storage = "/test-conv-files/incremental"
    clearStorage(storage)
    const { context } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const id = manager.getActiveID()
    const messages = Array.from({ length: MESSAGES_PER_CHUNK * 2 + 4 }, (_, i) => message(`m${i}`))
    manager.saveActiveSnapshot(snap(messages))
    await manager.flushPersist()

    vi.mocked(vscode.workspace.fs.writeFile).mockClear()
    const changed = messages.slice()
    changed[changed.length - 1] = message("m36", "streamed text")
    manager.saveActiveSnapshot(snap(changed))
    await manager.flushPersist()

    const writes = vi.mocked(vscode.workspace.fs.writeFile).mock.calls
    expect(writes).toHaveLength(1)
    expect(String(writes[0]![0])).toContain(`/conversations/${id}/2.json`)
    expect(readChunk(storage, id, 2)!.at(-1)).toEqual(changed.at(-1))
  })

  it("keeps a streaming persist in a long conversation bounded to one chunk", async () => {
    const storage = "/test-conv-files/long-history"
    clearStorage(storage)
    const { context, workspaceState } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const id = manager.getActiveID()
    const payload = "x".repeat(2048)
    const messages = Array.from({ length: MESSAGES_PER_CHUNK * 40 + 3 }, (_, i) =>
      message(`m${i}`, `text ${i}`, i % 10 === 0 ? payload : ""),
    )
    const historyBytes = JSON.stringify(messages).length
    manager.saveActiveSnapshot(snap(messages))
    await manager.flushPersist()

    vi.mocked(vscode.workspace.fs.writeFile).mockClear()
    workspaceState.update.mockClear()
    const changed = messages.slice()
    changed[changed.length - 1] = message("last", "streamed")
    manager.rename(id, "long chat")
    manager.saveActiveSnapshot(snap(changed))
    await manager.flushPersist()

    const chunkWrites = vi.mocked(vscode.workspace.fs.writeFile).mock.calls
    expect(chunkWrites).toHaveLength(1)
    expect(String(chunkWrites[0]![0])).toContain(`/conversations/${id}/40.json`)
    expect(chunkWrites[0]![1].byteLength).toBeLessThan(historyBytes / 10)

    const metadataWrites = workspaceState.update.mock.calls.filter((c) => c[0] === CONVERSATION_INDEX_KEY)
    expect(metadataWrites).toHaveLength(1)
    const metadata = JSON.stringify(metadataWrites[0]![1])
    expect(metadata).not.toContain("streamed")
    expect(metadata.length).toBeLessThan(2000)
  })

  it("migrates legacy full conversations from workspaceState into chunk files", async () => {
    const storage = "/test-conv-files/legacy"
    clearStorage(storage)
    const seed = new Map<string, unknown>()
    const legacy: SavedConversation[] = [
      {
        id: "conv_legacy",
        title: "legacy chat",
        createdAt: 1,
        updatedAt: 2,
        messages: [message("m1", "hello"), message("m2", "world")],
      },
    ]
    seed.set(CONVERSATIONS_KEY, legacy)
    seed.set(ACTIVE_CONVERSATION_KEY, "conv_legacy")
    const { context } = fakeContext(storage, seed)
    const manager = new ConversationManager(context)
    expect(manager.loadActiveSnapshot().messages).toHaveLength(2)

    await manager.flushPersist()
    const stored = seed.get(CONVERSATION_INDEX_KEY) as StoredConversation[]
    expect(stored[0]!.messageCount).toBe(2)
    expect("messages" in stored[0]!).toBe(false)
    expect(seed.has(CONVERSATIONS_KEY)).toBe(false)
    expect(readChunk(storage, "conv_legacy", 0)).toHaveLength(2)

    const reloaded = new ConversationManager(context)
    await reloaded.load()
    expect(reloaded.loadActiveSnapshot().messages.map((m) => m.id)).toEqual(["m1", "m2"])
  })

  it("deletes a conversation's chunk files", async () => {
    const storage = "/test-conv-files/delete"
    clearStorage(storage)
    const { context } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const id = manager.getActiveID()
    manager.saveActiveSnapshot(snap([message("m1"), message("m2")]))
    await manager.flushPersist()
    expect(fsFiles.has(`file://${storage}/conversations/${id}/0.json`)).toBe(true)

    manager.remove(id)
    await manager.flushPersist()
    expect(fsFiles.has(`file://${storage}/conversations/${id}/0.json`)).toBe(false)
  })

  it("does not overwrite a conversation whose chunk failed to load", async () => {
    const storage = "/test-conv-files/failed-load"
    clearStorage(storage)
    const { context, seed } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const id = manager.getActiveID()
    manager.rename(id, "broken chat")
    const messages = Array.from({ length: MESSAGES_PER_CHUNK + 4 }, (_, i) => message(`m${i}`))
    manager.saveActiveSnapshot(snap(messages))
    await manager.flushPersist()
    const chunk1 = `file://${storage}/conversations/${id}/1.json`
    fsFiles.set(chunk1, new TextEncoder().encode("{broken"))

    const reloaded = new ConversationManager(context)
    await reloaded.load()
    expect(reloaded.loadActiveSnapshot().messages).toEqual([])
    expect(reloaded.failedLoadTitles()).toEqual(["broken chat"])
    reloaded.saveActiveSnapshot(snap([message("new")]))
    await reloaded.flushPersist()

    expect(readChunk(storage, id, 0)).toEqual(messages.slice(0, MESSAGES_PER_CHUNK))
    expect(new TextDecoder().decode(fsFiles.get(chunk1))).toBe("{broken")
    const meta = (seed.get(CONVERSATION_INDEX_KEY) as StoredConversation[]).find((c) => c.id === id)!
    expect(meta.messageCount).toBe(messages.length)
  })

  it("writes chunks atomically and leaves the old chunk intact if a write fails", async () => {
    const storage = "/test-conv-files/atomic"
    clearStorage(storage)
    const { context } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const id = manager.getActiveID()
    const messages = [message("m1", "before")]
    manager.saveActiveSnapshot(snap(messages))
    await manager.flushPersist()
    const before = readChunk(storage, id, 0)!

    const changed = [message("m1", "after")]
    manager.saveActiveSnapshot(snap(changed))
    vi.mocked(vscode.workspace.fs.rename).mockRejectedValueOnce(new Error("rename failed"))
    await expect(manager.flushPersist()).rejects.toThrow("rename failed")
    expect(readChunk(storage, id, 0)).toEqual(before)
    expect(fsFiles.has(`file://${storage}/conversations/${id}/0.json.tmp`)).toBe(false)

    await manager.flushPersist()
    expect(readChunk(storage, id, 0)).toEqual(changed)
  })

  it("does not rewrite every chunk on the first save after loading", async () => {
    const storage = "/test-conv-files/first-save"
    clearStorage(storage)
    const { context } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const messages = Array.from({ length: MESSAGES_PER_CHUNK * 2 + 2 }, (_, i) => message(`m${i}`))
    manager.saveActiveSnapshot(snap(messages))
    await manager.flushPersist()

    const reloaded = new ConversationManager(context)
    await reloaded.load()
    vi.mocked(vscode.workspace.fs.writeFile).mockClear()
    reloaded.saveActiveSnapshot(reloaded.loadActiveSnapshot())
    await reloaded.flushPersist()
    expect(vscode.workspace.fs.writeFile).not.toHaveBeenCalled()
  })

  it("keeps a chunk whose loader is replaced while the read is pending", async () => {
    const storage = "/test-conv-files/load-race"
    clearStorage(storage)
    const { context } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const id = manager.getActiveID()
    const messages = Array.from({ length: MESSAGES_PER_CHUNK + 2 }, (_, i) => message(`m${i}`))
    manager.saveActiveSnapshot(snap(messages))
    await manager.flushPersist()

    const read = vi.mocked(vscode.workspace.fs.readFile)
    const original = read.getMockImplementation()!
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    read.mockImplementationOnce(async (uri) => {
      await gate
      return original(uri)
    })
    const reloaded = new ConversationManager(context)
    const loading = reloaded.load()
    reloaded.trackSpend(id, 1.12)
    release()
    await loading
    reloaded.dispose()
    expect(reloaded.loadActiveSnapshot().messages.map((m) => m.id)).toEqual(messages.map((m) => m.id))
  })

  it("keeps surplus chunks when metadata fails, then deletes them after retry", async () => {
    const storage = "/test-conv-files/delete-order"
    clearStorage(storage)
    const { context, seed, workspaceState } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const id = manager.getActiveID()
    const messages = Array.from({ length: MESSAGES_PER_CHUNK * 2 + 8 }, (_, i) => message(`m${i}`))
    manager.saveActiveSnapshot(snap(messages))
    await manager.flushPersist()
    const chunk1 = `file://${storage}/conversations/${id}/1.json`
    const chunk2 = `file://${storage}/conversations/${id}/2.json`

    const changed = messages.slice(0, 10)
    manager.saveActiveSnapshot(snap(changed))
    workspaceState.update.mockRejectedValueOnce(new Error("metadata failed"))
    await expect(manager.flushPersist()).rejects.toThrow("metadata failed")
    expect(fsFiles.has(chunk1)).toBe(true)
    expect(fsFiles.has(chunk2)).toBe(true)
    expect(
      (seed.get(CONVERSATION_INDEX_KEY) as StoredConversation[]).find((c) => c.id === id)!.messageCount,
    ).toBe(messages.length)

    await manager.flushPersist()
    expect(fsFiles.has(chunk1)).toBe(false)
    expect(fsFiles.has(chunk2)).toBe(false)
    expect(readChunk(storage, id, 0)).toEqual(changed)
    expect(
      (seed.get(CONVERSATION_INDEX_KEY) as StoredConversation[]).find((c) => c.id === id)!.messageCount,
    ).toBe(10)
  })

  it("serializes overlapping persists so an older write cannot land last", async () => {
    const storage = "/test-conv-files/persist-queue"
    clearStorage(storage)
    const { context } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const id = manager.getActiveID()
    const messages = [message("m0"), message("m1")]
    manager.saveActiveSnapshot(snap(messages))
    await manager.flushPersist()

    const write = vi.mocked(vscode.workspace.fs.writeFile)
    const original = write.getMockImplementation()!
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    write.mockClear()
    write.mockImplementationOnce(async (uri, content) => {
      await gate
      return original(uri, content)
    })

    const older = messages.slice()
    older[1] = message("m1", "older")
    manager.saveActiveSnapshot(snap(older))
    const first = manager.flushPersist()
    await Promise.resolve()
    expect(write).toHaveBeenCalledTimes(1)
    const newer = older.concat(message("m2"))
    manager.saveActiveSnapshot(snap(newer))
    const second = manager.flushPersist()
    await Promise.resolve()
    expect(write).toHaveBeenCalledTimes(1)
    release()
    await Promise.all([first, second])

    expect(readChunk(storage, id, 0)!.map((m) => m.id)).toEqual(["m0", "m1", "m2"])
  })

  it("reads a longer last chunk when metadata count is behind", async () => {
    const storage = "/test-conv-files/longer-last-chunk"
    clearStorage(storage)
    const { context, seed } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const id = manager.getActiveID()
    const messages = Array.from({ length: 20 }, (_, i) => message(`m${i}`))
    manager.saveActiveSnapshot(snap(messages))
    await manager.flushPersist()
    const grown = messages.concat(message("m20"))
    manager.saveActiveSnapshot(snap(grown))
    await manager.flushPersist()
    const meta = (seed.get(CONVERSATION_INDEX_KEY) as StoredConversation[]).find((c) => c.id === id)!
    meta.messageCount = 20 // metadata update did not land

    const reloaded = new ConversationManager(context)
    await reloaded.load()
    expect(reloaded.failedLoadTitles()).toEqual([])
    expect(reloaded.loadActiveSnapshot().messages.map((m) => m.id)).toEqual(grown.map((m) => m.id))
    await reloaded.flushPersist()
    expect(
      (seed.get(CONVERSATION_INDEX_KEY) as StoredConversation[]).find((c) => c.id === id)!.messageCount,
    ).toBe(21)
  })

  it("reads a short chunk where an interrupted save cut the chat", async () => {
    const storage = "/test-conv-files/short-last-chunk"
    clearStorage(storage)
    const { context, seed, workspaceState } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const id = manager.getActiveID()
    const messages = Array.from({ length: MESSAGES_PER_CHUNK * 2 + 8 }, (_, i) => message(`m${i}`))
    manager.saveActiveSnapshot(snap(messages))
    await manager.flushPersist()
    const changed = messages.slice(0, 10)
    manager.saveActiveSnapshot(snap(changed))
    workspaceState.update.mockRejectedValueOnce(new Error("metadata failed"))
    await expect(manager.flushPersist()).rejects.toThrow("metadata failed")
    expect(fsFiles.has(`file://${storage}/conversations/${id}/1.json`)).toBe(true)

    const reloaded = new ConversationManager(context)
    await reloaded.load()
    expect(reloaded.failedLoadTitles()).toEqual([])
    expect(reloaded.loadActiveSnapshot().messages.map((m) => m.id)).toEqual(changed.map((m) => m.id))
    await reloaded.flushPersist()
    expect(fsFiles.has(`file://${storage}/conversations/${id}/1.json`)).toBe(false)
    expect(
      (seed.get(CONVERSATION_INDEX_KEY) as StoredConversation[]).find((c) => c.id === id)!.messageCount,
    ).toBe(10)
  })

  it("writes metadata counts from the chunk plan when a message arrives mid-write", async () => {
    const storage = "/test-conv-files/plan-counts"
    clearStorage(storage)
    const { context, seed } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const id = manager.getActiveID()
    const messages = Array.from({ length: 20 }, (_, i) => message(`m${i}`))
    manager.saveActiveSnapshot(snap(messages))
    await manager.flushPersist()

    const write = vi.mocked(vscode.workspace.fs.writeFile)
    const original = write.getMockImplementation()!
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    write.mockClear()
    write.mockImplementationOnce(async (uri, content) => {
      await gate
      return original(uri, content)
    })

    const firstGrowth = messages.concat(message("m20"))
    manager.saveActiveSnapshot(snap(firstGrowth))
    const first = manager.flushPersist()
    await Promise.resolve()
    expect(write).toHaveBeenCalledTimes(1)
    const secondGrowth = firstGrowth.concat(message("m21"))
    manager.saveActiveSnapshot(snap(secondGrowth))
    release()
    await first

    const stored = () => (seed.get(CONVERSATION_INDEX_KEY) as StoredConversation[]).find((c) => c.id === id)!
    expect(stored().messageCount).toBe(21)
    expect(readChunk(storage, id, 1)).toHaveLength(5)

    await manager.flushPersist()
    expect(stored().messageCount).toBe(22)
    expect(readChunk(storage, id, 1)).toHaveLength(6)
  })

  it("brings over legacy conversations missing from the index", async () => {
    const storage = "/test-conv-files/merge-legacy"
    clearStorage(storage)
    const { context, seed } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const id = manager.getActiveID()
    manager.saveActiveSnapshot(snap([message("a1"), message("a2")]))
    await manager.flushPersist()

    const legacyOld: SavedConversation = {
      id: "conv_old",
      title: "from older build",
      createdAt: 1,
      updatedAt: 2,
      messages: [message("old1"), message("old2")],
    }
    seed.set(CONVERSATIONS_KEY, [
      { id, title: "duplicate of index", createdAt: 1, updatedAt: 1, messages: [message("dup")] },
      legacyOld,
    ])
    seed.set(ACTIVE_CONVERSATION_KEY, "conv_old")

    const merged = new ConversationManager(context)
    await merged.load()
    expect(merged.summaries().map((s) => s.id).sort()).toEqual([id, "conv_old"].sort())
    expect(merged.getActiveID()).toBe("conv_old")
    expect(merged.loadActiveSnapshot().messages.map((m) => m.id)).toEqual(["old1", "old2"])

    await merged.flushPersist()
    const stored = seed.get(CONVERSATION_INDEX_KEY) as StoredConversation[]
    expect(stored.map((c) => c.id).sort()).toEqual([id, "conv_old"].sort())
    expect(stored.find((c) => c.id === "conv_old")!.messageCount).toBe(2)
    expect(seed.has(CONVERSATIONS_KEY)).toBe(false)
    expect(readChunk(storage, "conv_old", 0)).toEqual(legacyOld.messages)
  })

  // A shortened chat deletes the chunk files it no longer needs after its
  // count is saved; a delete that does not land leaves them in the folder.
  it.each([
    { cut: "three chunks to one, both old chunks left", from: MESSAGES_PER_CHUNK * 3, to: MESSAGES_PER_CHUNK, left: [1, 2] },
    { cut: "three chunks to one, the last old chunk left past a gap", from: MESSAGES_PER_CHUNK * 3, to: MESSAGES_PER_CHUNK, left: [2] },
    { cut: "its only turn undone, the chunk left", from: 2, to: 0, left: [0] },
    { cut: "two chunks to nothing, the second left", from: MESSAGES_PER_CHUNK + 4, to: 0, left: [1] },
  ])("ends a shortened chat at its count ($cut) (#875)", async ({ from, to, left }) => {
    const storage = `/test-conv-files/left-behind-${from}-${to}-${left.join("-")}`
    clearStorage(storage)
    const { context } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const id = manager.getActiveID()
    const messages = Array.from({ length: from }, (_, i) => message(`m${i}`))
    manager.saveActiveSnapshot(snap(messages))
    await manager.flushPersist()
    const old = left.map((index) => fsFiles.get(chunkKey(storage, id, index))!)
    const kept = messages.slice(0, to)
    manager.saveActiveSnapshot(snap(kept))
    await manager.flushPersist()
    left.forEach((index, i) => fsFiles.set(chunkKey(storage, id, index), old[i]!))

    const reloaded = new ConversationManager(context)
    await reloaded.load()
    expect(reloaded.failedLoadTitles()).toEqual([])
    expect(reloaded.loadActiveSnapshot().messages.map((m) => m.id)).toEqual(kept.map((m) => m.id))
  })

  it("reads every chunk when the chat grew into a new one and the count stayed behind", async () => {
    const storage = "/test-conv-files/grew-into-new-chunk"
    clearStorage(storage)
    const { context, workspaceState } = fakeContext(storage)
    const manager = new ConversationManager(context)
    const messages = Array.from({ length: MESSAGES_PER_CHUNK + 4 }, (_, i) => message(`m${i}`))
    manager.saveActiveSnapshot(snap(messages.slice(0, 10)))
    await manager.flushPersist()
    manager.saveActiveSnapshot(snap(messages))
    workspaceState.update.mockRejectedValueOnce(new Error("metadata failed"))
    await expect(manager.flushPersist()).rejects.toThrow("metadata failed")

    const reloaded = new ConversationManager(context)
    await reloaded.load()
    expect(reloaded.loadActiveSnapshot().messages.map((m) => m.id)).toEqual(messages.map((m) => m.id))
  })
})
