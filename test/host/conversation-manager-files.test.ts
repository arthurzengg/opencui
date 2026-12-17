import { describe, expect, it, vi } from "vitest"
import * as vscode from "vscode"
import { ConversationManager } from "../../src/chat/conversation-manager"
import {
  ACTIVE_CONVERSATION_KEY,
  CONVERSATIONS_KEY,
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

function readChunk(storageBase: string, id: string, index: number) {
  const bytes = fsFiles.get(`file://${storageBase}/conversations/${id}/${index}.json`)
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

    const stored = seed.get(CONVERSATIONS_KEY) as StoredConversation[]
    const meta = stored.find((c) => c.id === id)!
    expect(meta.messageCount).toBe(messages.length)
    expect("messages" in meta).toBe(false)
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

    const metadataWrites = workspaceState.update.mock.calls.filter((c) => c[0] === CONVERSATIONS_KEY)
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
    const stored = seed.get(CONVERSATIONS_KEY) as StoredConversation[]
    expect(stored[0]!.messageCount).toBe(2)
    expect("messages" in stored[0]!).toBe(false)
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
})
