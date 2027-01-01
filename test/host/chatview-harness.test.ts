import { readFileSync } from "node:fs"
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import * as vscode from "vscode"
import type { SessionMessageInfo } from "@opencode/client/promise"
import { createV1Api } from "../../src/backend/v1"
import { mapMessages } from "../../src/backend/v2/map"
import { startMockOpencode, type MockOpencodeServer } from "./mock-opencode-server"
import { ChatView } from "../../src/chat/view"
import { DEFAULT_MENTION_MAX_BYTES } from "../../src/chat/prompt-builder"
import {
  ACTIVE_CONVERSATION_KEY,
  CONVERSATIONS_KEY,
  CONVERSATION_INDEX_KEY,
  MESSAGES_PER_CHUNK,
  type SavedConversation,
} from "../../src/chat/conversation-store"
import { getOutputChannel } from "../../src/output"
import { editorChanges } from "../../src/review/editor-changes"
import { UNDO_CHANGE } from "../../src/review/editor-rows"
import { UNSAVED_WAIT_MS } from "../../src/review/typed-changes"
import { PERMISSION_RULES_KEY } from "../../src/chat/permission-rules"
import type { PermissionRuleInfo } from "../../src/protocol"
import { AgentTaskStore, type AgentTask } from "../../src/agents/task-store"
import type { Backend, ServerManager } from "../../src/server"
import { Preferences } from "../../src/preferences"
import type { RecentEditsTracker } from "../../src/workspace-context/recent-edits"
import type { Inbound, Outbound } from "../../src/protocol"

// Constructs a real ChatView against the mock opencode server and a fake
// WebviewView, then drives it the way the webview would: post Inbound
// messages, script SSE events, and assert on the Outbound stream plus the
// workspaceState snapshot. This is the only test that exercises ChatView's
// own wiring (onMessage dispatch, applyLocal persistence mirror, abort
// gating) rather than the extracted modules.

const SESSION_ID = "ses_test" // what the mock server's POST /session returns

type Memento = {
  keys: () => readonly string[]
  get: (key: string, defaultValue?: unknown) => unknown
  update: (key: string, value: unknown) => Promise<void>
}

function makeMemento(): Memento {
  const store = new Map<string, unknown>()
  return {
    keys: () => [...store.keys()],
    get: (key, defaultValue) => (store.has(key) ? store.get(key) : defaultValue),
    update: async (key, value) => {
      if (value === undefined) store.delete(key)
      else store.set(key, value)
    },
  }
}

function makeFakeWebviewView() {
  const posted: Outbound[] = []
  let receive: ((msg: Inbound) => unknown) | undefined
  let disposeCb: (() => void) | undefined
  const view = {
    webview: {
      options: {},
      html: "",
      cspSource: "vscode-resource:",
      onDidReceiveMessage: (cb: (msg: Inbound) => unknown) => {
        receive = cb
        return { dispose: vi.fn() }
      },
      postMessage: (msg: Outbound) => {
        posted.push(msg)
        return Promise.resolve(true)
      },
      asWebviewUri: (uri: unknown) => uri,
    },
    onDidDispose: (cb: () => void) => {
      disposeCb = cb
      return { dispose: vi.fn() }
    },
    onDidChangeVisibility: (cb: () => void) => {
      visibilityCb = cb
      return { dispose: vi.fn() }
    },
    visible: true,
    badge: undefined as { value: number; tooltip: string } | undefined,
    show: vi.fn(),
  }
  let visibilityCb: (() => void) | undefined
  return {
    view: view as unknown as vscode.WebviewView,
    posted,
    // resolveWebviewView registers a callback that returns onMessage's
    // promise, so awaiting this awaits the full host-side handling.
    send: (msg: Inbound) => Promise.resolve(receive?.(msg)),
    disposeView: () => disposeCb?.(),
    setVisible: (visible: boolean) => {
      view.visible = visible
      visibilityCb?.()
    },
    badge: () => view.badge,
  }
}

async function until(cond: () => boolean, ms = 4000) {
  const start = Date.now()
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("condition not met in time")
    await new Promise((r) => setTimeout(r, 10))
  }
}

let server: MockOpencodeServer
let harness: {
  chatView: ChatView
  posted: Outbound[]
  send: (msg: Inbound) => Promise<unknown>
  disposeView: () => void
  setVisible: (visible: boolean) => void
  badge: () => { value: number; tooltip: string } | undefined
  workspaceState: Memento
  servers: ServerManager
  taskStore: AgentTaskStore
  prefs: Preferences
  reopen: () => Promise<ReturnType<typeof makeFakeWebviewView>>
  /** A setting changed, as the views of this test are told. */
  settingChanged: (section: string) => void
}

beforeEach(async () => {
  server = await startMockOpencode()
  const backend = { url: server.url, api: createV1Api(server.url, "/ws"), directory: "/ws" } as unknown as Backend
  const servers = {
    ensure: vi.fn(async () => backend),
    currentWorkspace: vi.fn(() => undefined),
    currentBackend: vi.fn(() => backend),
  } as unknown as ServerManager
  // The real preferences: a conversation's own model, effort and agent pass through them (#887).
  const prefs = new Preferences(makeMemento() as unknown as vscode.Memento)
  vi.spyOn(prefs, "setModel")
  vi.spyOn(prefs, "setAgent")
  vi.spyOn(prefs, "setProviderCollapsed")
  const workspaceState = makeMemento()
  const context = {
    workspaceState,
    globalState: makeMemento(),
    extensionUri: vscode.Uri.file("/ext"),
    storageUri: vscode.Uri.file("/storage"),
    subscriptions: [],
  } as unknown as vscode.ExtensionContext

  const taskStore = new AgentTaskStore(makeMemento() as unknown as vscode.Memento)
  // The stub keeps every listener ever registered, those of earlier tests' views too.
  const listening = vi.mocked(vscode.workspace.onDidChangeConfiguration).mock.calls
  const listenedBefore = listening.length
  const settingChanged = (section: string) => {
    for (const [listener] of listening.slice(listenedBefore)) listener({ affectsConfiguration: (name: string) => name === section })
  }
  const chatView = new ChatView(
    context,
    servers,
    prefs,
    {} as RecentEditsTracker, // only consulted when backend.workspace is set
    taskStore,
  )
  const fake = makeFakeWebviewView()
  await chatView.resolveWebviewView(fake.view)
  const reopened: Array<() => void> = []
  // The window after a reload: a new ChatView over the same storage.
  const reopen = async () => {
    const next = makeFakeWebviewView()
    reopened.push(next.disposeView)
    await new ChatView(context, servers, prefs, {} as RecentEditsTracker, taskStore).resolveWebviewView(next.view)
    return next
  }
  const disposeView = () => {
    fake.disposeView()
    for (const dispose of reopened) dispose()
  }
  harness = { chatView, posted: fake.posted, send: fake.send, disposeView, setVisible: fake.setVisible, badge: fake.badge, workspaceState, servers, taskStore, prefs, reopen, settingChanged }
})

afterEach(async () => {
  harness.disposeView() // aborts the SSE subscription and flushes persistence
  await server.close()
})

function savedConversations(storageBase = "/storage"): SavedConversation[] {
  const fsFiles = (vscode as unknown as { __fsFiles: Map<string, Uint8Array> }).__fsFiles
  const stored = (harness.workspaceState.get(CONVERSATION_INDEX_KEY) ??
    harness.workspaceState.get(CONVERSATIONS_KEY) ??
    []) as Array<Record<string, unknown>>
  return stored.map((meta) => {
    if (Array.isArray(meta.messages)) return meta as unknown as SavedConversation
    const id = meta.id as string
    const count = typeof meta.messageCount === "number" ? meta.messageCount : 0
    const chunks = Math.ceil(count / MESSAGES_PER_CHUNK)
    const messages = []
    const decoder = new TextDecoder()
    for (let index = 0; index < chunks; index++) {
      const bytes = fsFiles.get(`file://${storageBase}/conversations/${id}/${index}.json`)
      if (bytes) messages.push(...(JSON.parse(decoder.decode(bytes)) as unknown[]))
    }
    return { ...(meta as unknown as SavedConversation), messages: messages.slice(0, count) as SavedConversation["messages"] }
  })
}

/** The open conversation, as the webview was last told. */
function activeConversationID(): string {
  const told = harness.posted.filter((m): m is Extract<Outbound, { type: "conversations" }> => m.type === "conversations").at(-1)
  return told?.activeID ?? ""
}

describe("ChatView harness: mounted handshake", () => {
  it("posts ready, restores the default conversation, and reports connected", async () => {
    await harness.send({ type: "mounted" })
    const types = harness.posted.map((m) => m.type)
    expect(types[0]).toBe("ready")
    expect(types).toContain("conversations")
    expect(types).toContain("restore")
    const restore = harness.posted.find((m) => m.type === "restore")
    expect(restore && "messages" in restore ? restore.messages : undefined).toEqual([])
    expect(
      harness.posted.some((m) => m.type === "connected" && m.connected === true),
    ).toBe(true)
  })
})

describe("ChatView harness: openExternal", () => {
  it("routes an http(s) URL to vscode.env.openExternal", async () => {
    vi.mocked(vscode.env.openExternal).mockClear()
    await harness.send({ type: "openExternal", url: "https://example.com/docs" })
    expect(vscode.env.openExternal).toHaveBeenCalledTimes(1)
    const uri = vi.mocked(vscode.env.openExternal).mock.calls[0]![0]
    expect(String(uri)).toContain("https://example.com/docs")
  })

  it("refuses non-http schemes at the trust boundary", async () => {
    vi.mocked(vscode.env.openExternal).mockClear()
    await harness.send({ type: "openExternal", url: "javascript:alert(1)" })
    await harness.send({ type: "openExternal", url: "file:///etc/passwd" })
    expect(vscode.env.openExternal).not.toHaveBeenCalled()
  })
})

describe("ChatView harness: openFile", () => {
  const doc = { uri: vscode.Uri.file("/workspace/src/foo.ts") }

  it("selects the whole lines a mention names", async () => {
    vi.mocked(vscode.workspace.openTextDocument).mockResolvedValueOnce(doc as never)
    vi.mocked(vscode.window.showTextDocument).mockClear()
    await harness.send({ type: "openFile", path: "src/foo.ts", lines: [5, 9] })
    expect(vscode.window.showTextDocument).toHaveBeenCalledWith(doc, { selection: new vscode.Range(4, 0, 9, 0) })
  })

  it("opens the file with no selection when the lines are not lines", async () => {
    for (const lines of [[0, 3], [9, 5], [1.5, 2]] as Array<[number, number]>) {
      vi.mocked(vscode.workspace.openTextDocument).mockResolvedValueOnce(doc as never)
      vi.mocked(vscode.window.showTextDocument).mockClear()
      await harness.send({ type: "openFile", path: "src/foo.ts", lines })
      expect(vscode.window.showTextDocument).toHaveBeenCalledWith(doc)
    }
  })

  // An old message can name a file that has moved since.
  it("says so when the file cannot be opened", async () => {
    vi.mocked(vscode.workspace.openTextDocument).mockRejectedValueOnce(new Error("no such file"))
    vi.mocked(vscode.window.showWarningMessage).mockClear()
    await harness.send({ type: "openFile", path: "src/gone.ts" })
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith("OpenCode Panel: could not open src/gone.ts.")
  })
})

describe("ChatView harness: addSelectionToChat", () => {
  it("injects the context label into the composer after mounted", async () => {
    const win = vscode.window as unknown as { activeTextEditor: unknown }
    win.activeTextEditor = {
      document: {
        uri: vscode.Uri.file("/workspace/src/foo.ts"),
        languageId: "ts",
        getText: () => "x",
      },
      selection: { isEmpty: false, start: { line: 4 }, end: { line: 8 } },
    }
    const addPromise = harness.chatView.addSelectionToChat()
    await harness.send({ type: "mounted" })
    await addPromise
    expect(harness.posted).toContainEqual({ type: "appendComposerText", text: "@src/foo.ts#L5-9 ", mention: "src/foo.ts#L5-9" })
    win.activeTextEditor = undefined
  })

  it("does nothing without an editor context", async () => {
    const win = vscode.window as unknown as { activeTextEditor: unknown }
    win.activeTextEditor = undefined
    await harness.send({ type: "mounted" })
    await harness.chatView.addSelectionToChat()
    expect(harness.posted.some((m) => m.type === "appendComposerText")).toBe(false)
  })
})

describe("ChatView harness: send round-trip", () => {
  it("creates a session, dispatches the prompt, streams the reply, and persists the turn", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "hello there" })

    // The prompt reached the mock server against the created session.
    expect(server.prompts).toHaveLength(1)
    expect(server.prompts[0]!.sessionID).toBe(SESSION_ID)
    expect(JSON.stringify(server.prompts[0]!.body)).toContain("hello there")

    // The user bubble was posted optimistically before any SSE event.
    const userMsg = harness.posted.find((m) => m.type === "userMessage")
    expect(userMsg && "text" in userMsg ? userMsg.text : undefined).toBe("hello there")
    const userID = userMsg && "id" in userMsg ? userMsg.id : ""

    // Stream the turn: user association, assistant start, two text chunks,
    // terminal finish, idle.
    server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
    await until(() =>
      harness.posted.some((m) => m.type === "userMessageBackendID" && m.backendID === "usr_1"),
    )
    const assoc = harness.posted.find((m) => m.type === "userMessageBackendID")
    expect(assoc && "id" in assoc ? assoc.id : undefined).toBe(userID)

    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID } })
    server.push({
      type: "message.part.updated",
      part: { id: "part_1", messageID: "msg_a", sessionID: SESSION_ID, type: "text", text: "Hi" },
    })
    server.push({
      type: "message.part.updated",
      part: { id: "part_1", messageID: "msg_a", sessionID: SESSION_ID, type: "text", text: "Hi there" },
    })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID, finish: "stop" } })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))

    expect(harness.posted.some((m) => m.type === "assistantStart" && m.id === "a_msg_a")).toBe(true)
    const deltas = harness.posted.flatMap((m) => (m.type === "textDelta" ? [m.delta] : []))
    expect(deltas.join("")).toBe("Hi there")
    expect(harness.posted.some((m) => m.type === "assistantDone" && m.id === "a_msg_a")).toBe(true)

    // What the webview rendered is exactly what got persisted.
    await harness.chatView.flushPersist()
    const conversations = savedConversations()
    expect(conversations).toHaveLength(1)
    const active = conversations[0]!
    expect(active.sessionID).toBe(SESSION_ID)
    expect(active.messages).toHaveLength(2)
    const [user, assistant] = active.messages
    expect(user!.role).toBe("user")
    expect(user!.backendID).toBe("usr_1")
    expect(user!.blocks).toContainEqual({ type: "text", text: "hello there" })
    expect(assistant!.role).toBe("assistant")
    expect(assistant!.blocks).toEqual([{ type: "text", text: "Hi there" }])
    expect(assistant!.pending).toBe(false)
    expect(assistant!.stopped).toBeUndefined()
  })
})

describe("ChatView harness: the typed text travels apart from injected context (#666)", () => {
  it("sends the context as a synthetic part ahead of the user's own text", async () => {
    const fsFiles = (vscode as unknown as { __fsFiles: Map<string, Uint8Array> }).__fsFiles
    const key = vscode.Uri.file("/workspace/src/foo.ts").toString()
    fsFiles.set(key, new TextEncoder().encode("export const x = 1\n"))
    try {
      await harness.send({ type: "mounted" })
      await harness.send({ type: "send", text: "explain this", mentions: ["src/foo.ts"] })
      await until(() => server.prompts.length === 1)

      const body = server.prompts[0]!.body as { parts: Array<{ type: string; text?: string; synthetic?: boolean }> }
      const texts = body.parts.filter((p) => p.type === "text")
      expect(texts).toHaveLength(2)
      expect(texts[0]!.synthetic).toBe(true)
      expect(texts[0]!.text).toContain("Files attached:")
      expect(texts[0]!.text).toContain("@src/foo.ts")
      expect(texts[0]!.text).not.toContain("explain this")
      expect(texts[1]).toEqual({ type: "text", text: "explain this" })
      // A 1.x server is not handed the file a second way.
      expect(body).not.toHaveProperty("mentionFiles")
    } finally {
      fsFiles.delete(key)
    }
  })

  it("hands a mentioned file over as a file where the server takes files, and keeps its text out of the context (#844)", async () => {
    const fsFiles = (vscode as unknown as { __fsFiles: Map<string, Uint8Array> }).__fsFiles
    const key = vscode.Uri.file("/workspace/src/foo.ts").toString()
    const bytes = new TextEncoder().encode("export const x = 1\n")
    fsFiles.set(key, bytes)
    // A binary file past the whole budget: sent as a file it could only go cut.
    const binaryKey = vscode.Uri.file("/workspace/tool.bin").toString()
    fsFiles.set(binaryKey, new Uint8Array(DEFAULT_MENTION_MAX_BYTES + 1))
    const backend = await harness.servers.ensure()
    ;(backend.api as { mentionsAsFiles: boolean }).mentionsAsFiles = true
    const prompt = vi.spyOn(backend.api.session, "promptAsync")
    try {
      await harness.send({ type: "mounted" })
      await harness.send({ type: "send", text: "explain @src/foo.ts with @tool.bin", mentions: ["src/foo.ts", "tool.bin"] })
      await until(() => server.prompts.length === 1)

      const body = prompt.mock.calls[0]![1]
      expect(body.mentionFiles).toEqual([
        { path: "/workspace/src/foo.ts", name: "src/foo.ts", bytes, mention: { start: 8, end: 19, text: "@src/foo.ts" } },
      ])
      expect(body.parts).toEqual([{ type: "text", text: "explain @src/foo.ts with @tool.bin" }])
    } finally {
      fsFiles.delete(key)
      fsFiles.delete(binaryKey)
    }
  })

  it("sends only the user's text when nothing surrounds it", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "hello there" })
    await until(() => server.prompts.length === 1)

    const body = server.prompts[0]!.body as { parts: unknown[] }
    expect(body.parts).toEqual([{ type: "text", text: "hello there" }])
  })
})

describe("ChatView harness: SSE re-attach mid-turn", () => {
  it("resumes the in-flight message in place: one row, text once, and that is what persists (#585)", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "hello there" })

    server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID } })
    server.push({
      type: "message.part.updated",
      part: { id: "part_1", messageID: "msg_a", sessionID: SESSION_ID, type: "text", text: "Hi" },
    })
    await until(() => harness.posted.some((m) => m.type === "textDelta"))

    // Transport drop: the view unsticks the composer and re-attaches to the
    // same (still running) session.
    server.dropClients()
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))
    await server.awaitClient()

    // opencode's end-of-part snapshot re-delivers the whole text; before
    // #585 the fresh subscription re-announced msg_a (second row, same id)
    // and re-emitted "Hi there" in full into both rows.
    server.push({
      type: "message.part.updated",
      part: { id: "part_1", messageID: "msg_a", sessionID: SESSION_ID, type: "text", text: "Hi there" },
    })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID, finish: "stop" } })
    await until(() => harness.posted.some((m) => m.type === "assistantDone" && m.id === "a_msg_a"))

    expect(harness.posted.filter((m) => m.type === "assistantStart" && m.id === "a_msg_a")).toHaveLength(1)
    const deltas = harness.posted.flatMap((m) => (m.type === "textDelta" ? [m.delta] : []))
    expect(deltas.join("")).toBe("Hi there")

    await harness.chatView.flushPersist()
    const assistants = savedConversations()[0]!.messages.filter((m) => m.role === "assistant")
    expect(assistants).toHaveLength(1)
    expect(assistants[0]!.blocks).toEqual([{ type: "text", text: "Hi there" }])
  })
})

describe("ChatView harness: Stop mid-stream", () => {
  it("posts aborted, aborts the session subtree, drops late deltas, and persists the Stopped state", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "long task" })

    server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID } })
    server.push({
      type: "message.part.updated",
      part: { id: "part_1", messageID: "msg_a", sessionID: SESSION_ID, type: "text", text: "Working" },
    })
    await until(() => harness.posted.some((m) => m.type === "textDelta"))

    await harness.send({ type: "abort" })

    // The webview learned about the stop immediately and the server-side
    // abort hit the session (the whole-subtree sweep starts at the root).
    expect(harness.posted.some((m) => m.type === "aborted")).toBe(true)
    expect(server.aborts).toContain(SESSION_ID)

    // opencode keeps draining its in-flight response for a moment — those
    // deltas must not mutate the already-stopped message.
    server.push({
      type: "message.part.updated",
      part: { id: "part_1", messageID: "msg_a", sessionID: SESSION_ID, type: "text", text: "Working on it still" },
    })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))

    const deltas = harness.posted.flatMap((m) => (m.type === "textDelta" ? [m.delta] : []))
    expect(deltas.join("")).toBe("Working")

    // The Stopped badge state is what gets persisted, not a pending message.
    await harness.chatView.flushPersist()
    const [active] = savedConversations()
    const assistant = active!.messages[1]
    expect(assistant!.role).toBe("assistant")
    expect(assistant!.stopped).toBe(true)
    expect(assistant!.pending).toBe(false)
    expect(assistant!.blocks).toEqual([{ type: "text", text: "Working" }])
  })

  // opencode 2.3 answers the Stop of a background subagent by reporting the
  // cancellation to the parent and starting a turn on it (#776).
  it("stops a turn the server starts while the Stop is settling", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "long task" })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID } })
    await until(() => harness.posted.some((m) => m.type === "assistantStart"))

    await harness.send({ type: "abort" })
    expect(server.aborts).toEqual([SESSION_ID])

    server.push({ type: "session.status", sessionID: SESSION_ID, status: { type: "busy" } })
    await until(() => server.aborts.length === 2)
    expect(server.aborts).toEqual([SESSION_ID, SESSION_ID])
  })
})

describe("ChatView harness: edit-in-place revert", () => {
  const EDIT_FAILED_TOAST = "Failed to edit the message. The conversation is unchanged."

  // One completed turn (user usr_1 + finished assistant, session idle) so
  // there is history the edit must either replace or leave intact.
  async function runTurn(): Promise<string> {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "original prompt" })
    server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID } })
    server.push({
      type: "message.part.updated",
      part: { id: "part_1", messageID: "msg_a", sessionID: SESSION_ID, type: "text", text: "answer" },
    })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID, finish: "stop" } })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))
    const userMsg = harness.posted.find((m) => m.type === "userMessage")
    return userMsg && "id" in userMsg ? userMsg.id : ""
  }

  async function persistedConversation(): Promise<SavedConversation> {
    await harness.chatView.flushPersist()
    return savedConversations()[0]!
  }

  it("truncates the turn and resends when the revert succeeds", async () => {
    const userID = await runTurn()

    await harness.send({ type: "editMessage", id: userID, text: "edited prompt" })

    expect(server.reverts).toHaveLength(1)
    expect(JSON.stringify(server.reverts[0]!.body)).toContain("usr_1")
    expect(server.prompts).toHaveLength(2)
    expect(JSON.stringify(server.prompts[1]!.body)).toContain("edited prompt")

    const active = await persistedConversation()
    expect(active.messages).toHaveLength(1)
    expect(active.messages[0]!.blocks).toContainEqual({ type: "text", text: "edited prompt" })
  })

  it("aborts the edit when the revert reports an error: no truncation, no resend, a visible toast", async () => {
    const userID = await runTurn()
    server.setRevertStatus(500)

    await harness.send({ type: "editMessage", id: userID, text: "edited prompt" })

    expect(server.reverts).toHaveLength(1)
    expect(server.prompts).toHaveLength(1)
    expect(
      harness.posted.some((m) => m.type === "userMessage" && "text" in m && m.text === "edited prompt"),
    ).toBe(false)
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(EDIT_FAILED_TOAST)

    const active = await persistedConversation()
    expect(active.messages).toHaveLength(2)
    expect(active.messages[0]!.blocks).toContainEqual({ type: "text", text: "original prompt" })
    expect(active.messages[1]!.blocks).toContainEqual({ type: "text", text: "answer" })
  })

  it("aborts the edit when the revert call throws (connection drop): same untouched state", async () => {
    const userID = await runTurn()
    server.setRevertStatus(0)

    await harness.send({ type: "editMessage", id: userID, text: "edited prompt" })

    expect(server.prompts).toHaveLength(1)
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(EDIT_FAILED_TOAST)

    const active = await persistedConversation()
    expect(active.messages).toHaveLength(2)
  })
})

describe("ChatView harness: pre-dispatch send failures", () => {
  // The user bubble is already posted and the webview is busy by the time
  // these paths fail; failSend's sessionIdle is the only thing that re-enables
  // the composer, because a send that never dispatched produces no SSE events.

  it("posts sessionIdle and a toast when session.create reports an error", async () => {
    await harness.send({ type: "mounted" })
    server.setSessionCreateStatus(500)

    await harness.send({ type: "send", text: "doomed prompt" })

    expect(server.prompts).toHaveLength(0)
    expect(harness.posted.some((m) => m.type === "sessionIdle")).toBe(true)
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("Send failed"))
  })

  it("posts sessionIdle and a toast when session.create throws (connection drop)", async () => {
    await harness.send({ type: "mounted" })
    server.setSessionCreateStatus(0)

    await harness.send({ type: "send", text: "doomed prompt" })

    expect(server.prompts).toHaveLength(0)
    expect(harness.posted.some((m) => m.type === "sessionIdle")).toBe(true)
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("Send failed"))
  })

  it("posts sessionIdle alongside the disconnected banner when the backend cannot start", async () => {
    await harness.send({ type: "mounted" })
    vi.mocked(harness.servers.ensure).mockRejectedValue(new Error("spawn opencode ENOENT"))

    await harness.send({ type: "send", text: "doomed prompt" })

    expect(server.prompts).toHaveLength(0)
    expect(harness.posted.some((m) => m.type === "connected" && m.connected === false)).toBe(true)
    expect(harness.posted.some((m) => m.type === "sessionIdle")).toBe(true)
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("Send failed"))
  })

  it("posts sessionIdle and a toast when a custom command's session.create fails", async () => {
    await harness.send({ type: "mounted" })
    server.setSessionCreateStatus(500)

    await harness.send({ type: "runCommand", command: "definitely-custom", arguments: "" })

    expect(server.commandCalls).toHaveLength(0)
    expect(harness.posted.some((m) => m.type === "sessionIdle")).toBe(true)
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("Send failed"))
  })
})

describe("ChatView harness: post-dispatch send failures", () => {
  // Unlike the pre-dispatch failures above, the session already exists here.
  // A turn that never started produces no session.idle, so the unstick path
  // is the only thing that ends the webview's busy state.

  beforeEach(() => {
    vi.mocked(vscode.window.showErrorMessage).mockClear()
  })

  it("posts sessionIdle and a toast when prompt_async reports an error", async () => {
    await harness.send({ type: "mounted" })
    server.setPromptStatus(500)

    await harness.send({ type: "send", text: "doomed prompt" })

    // The dispatch reached a real session: not one of the pre-dispatch bails above.
    expect(server.prompts).toHaveLength(1)
    expect(harness.posted.some((m) => m.type === "sessionIdle")).toBe(true)
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("Send failed"))
  })

  it("posts sessionIdle and a toast when the prompt call throws (connection drop)", async () => {
    await harness.send({ type: "mounted" })
    server.setPromptStatus(0)

    await harness.send({ type: "send", text: "doomed prompt" })

    expect(harness.posted.some((m) => m.type === "sessionIdle")).toBe(true)
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("Send failed"))
  })

  it("posts sessionIdle when a custom command's dispatch reports an error", async () => {
    await harness.send({ type: "mounted" })
    server.setCommandStatus(500)

    await harness.send({ type: "runCommand", command: "definitely-custom", arguments: "" })

    expect(server.commandCalls).toHaveLength(1)
    expect(harness.posted.some((m) => m.type === "sessionIdle")).toBe(true)
  })
})

describe("ChatView harness: builtin command failures", () => {
  // beginBuiltinTurn has already posted the bubble (webview busy) by the time
  // /compact's summarize call fails; failBuiltinTurn's sessionIdle is the only
  // thing that recovers it, because a turn that never started produces no SSE
  // events.

  beforeEach(() => {
    vi.mocked(vscode.window.showErrorMessage).mockClear()
  })

  // One settled turn so /compact has a session to run against.
  async function completeTurn(): Promise<void> {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "original prompt" })
    server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID } })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID, finish: "stop" } })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))
  }

  function idleCount(): number {
    return harness.posted.filter((m) => m.type === "sessionIdle").length
  }

  it("unbricks the composer when /compact's summarize reports an error", async () => {
    await completeTurn()
    server.setSummarizeStatus(500)
    const before = idleCount()

    await harness.send({ type: "runCommand", command: "compact", arguments: "" })

    expect(idleCount()).toBe(before + 1)
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("Command failed"))
  })

  it("unbricks the composer when the summarize call throws (connection drop)", async () => {
    await completeTurn()
    server.setSummarizeStatus(0)
    const before = idleCount()

    await harness.send({ type: "runCommand", command: "compact", arguments: "" })

    expect(idleCount()).toBe(before + 1)
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("Command failed"))
  })
})

describe("ChatView harness: compaction summary turns", () => {
  it("forwards opencode's summary flag to the webview and persists it", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "please compact" })

    server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
    server.push({ type: "message.updated", info: { id: "msg_s", role: "assistant", sessionID: SESSION_ID, summary: true } })
    server.push({
      type: "message.part.updated",
      part: { id: "part_1", messageID: "msg_s", sessionID: SESSION_ID, type: "text", text: "anchored summary" },
    })
    server.push({ type: "message.updated", info: { id: "msg_s", role: "assistant", sessionID: SESSION_ID, summary: true, finish: "stop" } })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))

    expect(harness.posted.some((m) => m.type === "assistantSummary" && m.id === "a_msg_s")).toBe(true)

    await harness.chatView.flushPersist()
    const [active] = savedConversations()
    const assistant = active!.messages[1]!
    expect(assistant.role).toBe("assistant")
    expect(assistant.summary).toBe(true)
    expect(assistant.pending).toBe(false)
  })
})

describe("ChatView harness: attachment storage", () => {
  const fsFiles = (vscode as unknown as { __fsFiles: Map<string, Uint8Array> }).__fsFiles
  const PNG_BYTES = new Uint8Array([137, 80, 78, 71])
  const PNG_B64 = Buffer.from(PNG_BYTES).toString("base64")

  /**
   * A ChatView over a pre-seeded workspaceState — the beforeEach harness
   * constructs before a test can seed, so restore/migration flows need
   * their own instance. Uses a per-test storage root to keep the shared
   * fs map from cross-contaminating tests.
   */
  async function freshChatView(seed: SavedConversation[], storageBase: string) {
    const workspaceState = makeMemento()
    await workspaceState.update(CONVERSATIONS_KEY, seed)
    await workspaceState.update(ACTIVE_CONVERSATION_KEY, seed[0]!.id)
    const context = {
      workspaceState,
      globalState: makeMemento(),
      extensionUri: vscode.Uri.file("/ext"),
      storageUri: vscode.Uri.file(storageBase),
      subscriptions: [],
    } as unknown as vscode.ExtensionContext
    const prefs = new Preferences(makeMemento() as unknown as vscode.Memento)
    const chatView = new ChatView(
      context,
      harness.servers,
      prefs,
      {} as RecentEditsTracker,
      new AgentTaskStore(makeMemento() as unknown as vscode.Memento),
    )
    const fake = makeFakeWebviewView()
    await chatView.resolveWebviewView(fake.view)
    return { chatView, posted: fake.posted, send: fake.send, disposeView: fake.disposeView, workspaceState }
  }

  function seededConversation(blocks: SavedConversation["messages"][number]["blocks"]): SavedConversation {
    return {
      id: "conv_seed",
      title: "seeded",
      createdAt: 1,
      updatedAt: 1,
      messages: [{ id: "u_seed", role: "user", blocks }],
    }
  }

  it("warns with the chat's title when its transcript cannot be loaded", async () => {
    const warn = vi.mocked(vscode.window.showWarningMessage)
    warn.mockClear()
    const storageBase = "/store-broken"
    fsFiles.set(
      `file://${storageBase}/conversations/conv_bad/0.json`,
      new TextEncoder().encode("{broken"),
    )
    const workspaceState = makeMemento()
    await workspaceState.update(CONVERSATION_INDEX_KEY, [
      { id: "conv_bad", title: "broken chat", createdAt: 1, updatedAt: 1, messageCount: 1 },
    ])
    await workspaceState.update(ACTIVE_CONVERSATION_KEY, "conv_bad")
    const context = {
      workspaceState,
      globalState: makeMemento(),
      extensionUri: vscode.Uri.file("/ext"),
      storageUri: vscode.Uri.file(storageBase),
      subscriptions: [],
    } as unknown as vscode.ExtensionContext
    const prefs = new Preferences(makeMemento() as unknown as vscode.Memento)
    const chatView = new ChatView(
      context,
      harness.servers,
      prefs,
      {} as RecentEditsTracker,
      new AgentTaskStore(makeMemento() as unknown as vscode.Memento),
    )
    const fake = makeFakeWebviewView()
    await chatView.resolveWebviewView(fake.view)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"broken chat"'))
    fake.disposeView()
  })

  // Storing the bytes puts new messages in the conversation the host holds:
  // the rest of what it holds has to come through that (#864).
  it("leaves the conversation's review marks alone when it stores a sent attachment", async () => {
    const seed = { ...seededConversation([{ type: "text", text: "earlier" }]), reviewHunks: { "call_1:src/a.ts:h1": "accepted" as const } }
    const view = await freshChatView([seed], "/storage-marks")
    await view.send({ type: "mounted" })
    await view.send({
      type: "send",
      text: "look at this screenshot",
      attachments: [{ id: "att_1", mime: "image/png", filename: "shot.png", dataUrl: `data:image/png;base64,${PNG_B64}`, bytes: PNG_BYTES.byteLength }],
    })
    await until(() => server.prompts.length === 1)
    await view.chatView.flushPersist()

    const [saved] = view.workspaceState.get(CONVERSATION_INDEX_KEY) as Array<{ reviewHunks?: unknown }>
    const bytes = fsFiles.get("file:///storage-marks/conversations/conv_seed/0.json")!
    const messages = JSON.parse(new TextDecoder().decode(bytes)) as SavedConversation["messages"]
    expect(messages.at(-1)!.blocks[0]).toMatchObject({ type: "attachment", storageID: expect.stringMatching(/^att_/) })
    expect(saved!.reviewHunks).toEqual(seed.reviewHunks)
    view.disposeView()
  })

  it("stores sent attachment bytes on disk, strips them from workspaceState, and points the prompt at the file", async () => {
    // fsFiles is shared across the file's tests; diff keys instead of
    // grabbing the first match so leftovers from other tests can't leak in.
    const preexisting = new Set(fsFiles.keys())
    await harness.send({ type: "mounted" })
    await harness.send({
      type: "send",
      text: "look at this screenshot",
      attachments: [
        // No sourcePath — the pasted-image case that used to ride as base64.
        { id: "att_1", mime: "image/png", filename: "shot.png", dataUrl: `data:image/png;base64,${PNG_B64}`, bytes: PNG_BYTES.byteLength },
      ],
    })
    await until(() => server.prompts.length === 1)

    // The prompt part references the stored file, not an inline data URL.
    const body = server.prompts[0]!.body as { parts: Array<{ type: string; url?: string }> }
    const filePart = body.parts.find((p) => p.type === "file")!
    expect(filePart.url).toMatch(/^file:\/\/\/storage\/attachments\/att_/)

    // The bytes landed in the store exactly once.
    const storedKey = [...fsFiles.keys()].find(
      (k) => !preexisting.has(k) && k.startsWith("file:///storage/attachments/"),
    )!
    expect(fsFiles.get(storedKey)).toEqual(PNG_BYTES)

    // The webview still received the preview data URL on the wire.
    const posted = harness.posted.find((m) => m.type === "userMessage")!
    expect("attachments" in posted && posted.attachments?.[0]?.dataUrl).toContain("base64")

    // Persistence carries the reference, never the base64.
    await harness.chatView.flushPersist()
    const active = savedConversations().find((c) => c.messages.length > 0)!
    const block = active.messages[0]!.blocks[0]!
    expect(block).toMatchObject({ type: "attachment", storageID: expect.stringMatching(/^att_/) })
    expect((block as { dataUrl?: string }).dataUrl).toBeUndefined()
  })

  it("re-inflates image previews from the store when restoring a conversation", async () => {
    fsFiles.set("file:///storeB/attachments/attseed1", PNG_BYTES)
    const fresh = await freshChatView(
      [seededConversation([
        { type: "attachment", mime: "image/png", filename: "pic.png", bytes: PNG_BYTES.byteLength, storageID: "attseed1" },
        { type: "text", text: "restored" },
      ])],
      "/storeB",
    )
    await fresh.send({ type: "mounted" })
    const restore = fresh.posted.find((m) => m.type === "restore")!
    const block = ("messages" in restore ? restore.messages : [])[0]!.blocks[0]!
    expect(block).toMatchObject({ type: "attachment", dataUrl: `data:image/png;base64,${PNG_B64}` })
    fresh.disposeView()
  })

  it("migrates legacy inline attachments to the store on mount", async () => {
    const fresh = await freshChatView(
      [seededConversation([
        { type: "attachment", mime: "application/pdf", filename: "doc.pdf", bytes: PNG_BYTES.byteLength, dataUrl: `data:application/pdf;base64,${PNG_B64}` },
        { type: "text", text: "legacy" },
      ])],
      "/storeC",
    )
    await fresh.send({ type: "mounted" })

    // In-memory (and the restore post) keeps the dataUrl for this session,
    // but gains the storage reference.
    const restore = fresh.posted.find((m) => m.type === "restore")!
    const restored = ("messages" in restore ? restore.messages : [])[0]!.blocks[0]! as {
      storageID?: string
      dataUrl?: string
    }
    expect(restored.storageID).toMatch(/^att_/)
    expect(restored.dataUrl).toContain("base64")

    // Persisted state is stripped, and the bytes are on disk.
    await fresh.chatView.flushPersist()
    const persisted = (() => {
      const meta = (fresh.workspaceState.get(CONVERSATION_INDEX_KEY) as Array<Record<string, unknown>>)[0]!
      const bytes = fsFiles.get("file:///storeC/conversations/conv_seed/0.json")!
      const messages = JSON.parse(new TextDecoder().decode(bytes)) as SavedConversation["messages"]
      return { ...(meta as unknown as SavedConversation), messages }
    })()
    const block = persisted.messages[0]!.blocks[0]! as { storageID?: string; dataUrl?: string }
    expect(block.storageID).toBe(restored.storageID)
    expect(block.dataUrl).toBeUndefined()
    expect(fsFiles.get(`file:///storeC/attachments/${restored.storageID}`)).toEqual(PNG_BYTES)
    fresh.disposeView()
  })

  it("deletes now-unreferenced stored bytes when a conversation is deleted", async () => {
    const preexisting = new Set(fsFiles.keys())
    await harness.send({ type: "mounted" })
    await harness.send({
      type: "send",
      text: "attach then delete",
      attachments: [
        { id: "att_1", mime: "image/png", filename: "shot.png", dataUrl: `data:image/png;base64,${PNG_B64}`, bytes: PNG_BYTES.byteLength },
      ],
    })
    await until(() => server.prompts.length === 1)
    const storedKey = [...fsFiles.keys()].find(
      (k) => !preexisting.has(k) && k.startsWith("file:///storage/attachments/"),
    )
    expect(storedKey).toBeDefined()

    const activeID = harness.workspaceState.get(ACTIVE_CONVERSATION_KEY) as string
    await harness.send({ type: "deleteConversation", id: activeID })
    await until(() => !fsFiles.has(storedKey!))
  })
})

describe("ChatView harness: host-side delta coalescing", () => {
  it("batches token deltas into fewer posts, flushes before sessionIdle, and persists the full text", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "stream fast" })
    server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
    for (const ch of ["a", "b", "c", "d", "e"]) {
      server.push({ type: "message.part.delta", sessionID: SESSION_ID, messageID: "msg_a", partID: "p1", field: "text", delta: ch })
    }
    server.push({ type: "message.part.updated", part: { id: "p2", messageID: "msg_a", sessionID: SESSION_ID, type: "reasoning", text: "" } })
    server.push({ type: "message.part.delta", sessionID: SESSION_ID, messageID: "msg_a", partID: "p2", field: "text", delta: "R" })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))

    const textDeltas = harness.posted.filter((m) => m.type === "textDelta")
    expect(textDeltas.map((d) => ("delta" in d ? d.delta : "")).join("")).toBe("abcde")
    // Five tokens arrive inside one 25 ms window; the invariant that matters
    // is "fewer posts than tokens", not an exact batch count.
    expect(textDeltas.length).toBeLessThan(5)
    const reasoningDeltas = harness.posted.filter((m) => m.type === "reasoningDelta")
    expect(reasoningDeltas.map((d) => ("delta" in d ? d.delta : "")).join("")).toBe("R")

    // sessionIdle flushed the buffer before itself — buffered text can never
    // be overtaken by a later event.
    const types = harness.posted.map((m) => m.type)
    expect(types.lastIndexOf("textDelta")).toBeLessThan(types.indexOf("sessionIdle"))

    await harness.chatView.flushPersist()
    const [active] = savedConversations()
    const assistant = active!.messages[1]!
    expect(assistant.blocks).toContainEqual({ type: "text", text: "abcde" })
    expect(assistant.blocks).toContainEqual({ type: "reasoning", text: "R" })
  })

  it("keeps a reasoning/text/reasoning interleave in arrival order inside one flush window (#595)", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "interleave" })
    server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID } })
    const part = (id: string, type: "text" | "reasoning", text: string) => ({
      type: "message.part.updated",
      part: { id, messageID: "msg_a", sessionID: SESSION_ID, type, text },
    })
    const delta = (partID: string, delta: string) => ({
      type: "message.part.delta",
      sessionID: SESSION_ID,
      messageID: "msg_a",
      partID,
      field: "text",
      delta,
    })
    // Part announcements and end-of-part snapshots post nothing, so the
    // three deltas share one buffer window with no flush between them.
    server.push(part("p_r1", "reasoning", ""))
    server.push(delta("p_r1", "a"))
    server.push(part("p_r1", "reasoning", "a"))
    server.push(part("p_t", "text", ""))
    server.push(delta("p_t", "b"))
    server.push(part("p_t", "text", "b"))
    server.push(part("p_r2", "reasoning", ""))
    server.push(delta("p_r2", "c"))
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))

    const deltas = harness.posted
      .filter((m) => m.type === "textDelta" || m.type === "reasoningDelta")
      .map((m) => [m.type, "delta" in m ? m.delta : ""])
    expect(deltas).toEqual([
      ["reasoningDelta", "a"],
      ["textDelta", "b"],
      ["reasoningDelta", "c"],
    ])

    await harness.chatView.flushPersist()
    const [active] = savedConversations()
    expect(active!.messages[1]!.blocks).toEqual([
      { type: "reasoning", text: "a" },
      { type: "text", text: "b" },
      { type: "reasoning", text: "c" },
    ])
  })

  it("no longer logs a line per token delta", async () => {
    const appendLine = getOutputChannel().appendLine as unknown as ReturnType<typeof vi.fn>
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "quiet stream" })
    appendLine.mockClear()
    server.push({ type: "message.part.delta", sessionID: SESSION_ID, messageID: "msg_a", partID: "p1", field: "text", delta: "x" })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))

    const lines = appendLine.mock.calls.map((c) => String(c[0]))
    expect(lines.some((l) => l.includes("[sse] message.part.delta"))).toBe(false)
    expect(lines.some((l) => l.includes("[sse] session.idle"))).toBe(true)
  })
})

describe("ChatView harness: review-hunk sync debounce", () => {
  function editToolEvent(callID: string, status: "running" | "completed", filePath: string) {
    return {
      type: "message.part.updated",
      part: {
        id: `part_${callID}`,
        messageID: "msg_a",
        sessionID: SESSION_ID,
        type: "tool",
        callID,
        tool: "edit",
        state: {
          status,
          input: { filePath },
          ...(status === "completed"
            ? { metadata: { filediff: { patch: "@@ -1 +1 @@\n-old\n+new", additions: 1, deletions: 1 } } }
            : {}),
        },
      },
    }
  }

  async function startAssistantTurn(prompt: string) {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: prompt })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID } })
    await until(() => harness.posted.some((m) => m.type === "assistantStart"))
  }

  // The send pipeline stats other paths (context collectors), so counts are
  // filtered to the test's own file rather than cleared globally.
  function statCallsFor(name: string) {
    return vi
      .mocked(vscode.workspace.fs.stat)
      .mock.calls.filter((c) => String((c[0] as vscode.Uri | undefined)?.fsPath ?? c[0]).includes(name))
      .length
  }

  it("coalesces a burst of completed tool closures into one hunk-sync pass", async () => {
    await startAssistantTurn("edit a file five times")
    for (let i = 0; i < 5; i++) server.push(editToolEvent(`call_${i}`, "completed", "src/burst.ts"))

    // Each sync pass stats the changed path exactly once (the default fs.stat
    // mock resolves, so the first workspace candidate wins and nothing gets
    // purged or re-queued). Five closures inside one debounce window must
    // collapse to one pass — allow two in case a closure straddles the timer.
    await until(() => statCallsFor("burst.ts") > 0)
    await new Promise((r) => setTimeout(r, 250))
    expect(statCallsFor("burst.ts")).toBeLessThanOrEqual(2)
  })

  it("does not run the sync for non-completed tool ticks", async () => {
    await startAssistantTurn("edit a file")
    // Seed one completed change, then wait for its debounced pass: with a
    // change present, a sync pass — if one were wrongly queued later — would
    // stat this path again.
    server.push(editToolEvent("call_seed", "completed", "src/seed.ts"))
    await until(() => statCallsFor("seed.ts") === 1)

    for (let i = 0; i < 3; i++) server.push(editToolEvent(`call_run_${i}`, "running", "src/seed.ts"))
    await new Promise((r) => setTimeout(r, 250))
    expect(statCallsFor("seed.ts")).toBe(1)
  })
})

describe("ChatView harness: a permission request and its reply", () => {
  const cards = (id: string) => harness.posted.filter((m) => m.type === "permission" && m.id === id)

  it("Stop clears pending requests so a dead one cannot come back in the next turn", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "first try" })
    server.push({ type: "permission.updated", id: "perm_stale", sessionID: SESSION_ID, title: "T" })
    await until(() => cards("perm_stale").length === 1)

    await harness.send({ type: "abort" })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))

    await harness.send({ type: "send", text: "second try" })
    server.push({ type: "permission.updated", id: "perm_2", sessionID: SESSION_ID, title: "T2" })
    await until(() => cards("perm_2").length === 1)
    await harness.send({ type: "permissionReply", id: "perm_2", response: "once" })
    // Without the abort-time map clear, perm_stale would still count as open
    // and take the card back once perm_2 is answered.
    expect(cards("perm_stale")).toHaveLength(1)
  })

  it("a permission answered outside the panel dismisses the dialog", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "guarded edit" })

    server.push({ type: "permission.updated", id: "perm_ext", sessionID: SESSION_ID, title: "Edit file" })
    await until(() => cards("perm_ext").length === 1)

    // Nobody sent `permissionReply` — this is opencode reporting that something
    // else (a plugin, an `always` rule) answered. `permission.replied` keys the
    // permission as `permissionID`, not `id`.
    server.push({ type: "permission.replied", sessionID: SESSION_ID, permissionID: "perm_ext", response: "once" })
    await until(() => harness.posted.some((m) => m.type === "permissionResolved" && m.id === "perm_ext"))
  })

  it("ignores a reply for another session", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "guarded edit" })

    server.push({ type: "permission.updated", id: "perm_mine", sessionID: SESSION_ID, title: "Edit file" })
    await until(() => cards("perm_mine").length === 1)

    server.push({ type: "permission.replied", sessionID: "ses_other", permissionID: "perm_mine", response: "once" })
    await new Promise((r) => setTimeout(r, 50))
    expect(harness.posted.some((m) => m.type === "permissionResolved")).toBe(false)
  })

  it("routes the opencode >=1.18 shapes: permission.asked and a requestID-keyed reply", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "guarded edit" })

    // 1.18 renamed the ask event and dropped `title`; the request carries
    // `permission` + `patterns` instead (#520).
    server.push({
      type: "permission.asked",
      id: "perm_v2",
      sessionID: SESSION_ID,
      permission: "external_directory",
      patterns: ["/outside/*"],
      always: ["/outside/*"],
      tool: { messageID: "msg_1", callID: "call_1" },
    })
    await until(() => cards("perm_v2").length === 1)
    const dialog = cards("perm_v2")[0]
    expect(dialog && "title" in dialog ? dialog.title : "").toContain("external_directory")

    // 1.18 replies key the permission `requestID` and the answer `reply`.
    server.push({ type: "permission.replied", sessionID: SESSION_ID, requestID: "perm_v2", reply: "once" })
    await until(() => harness.posted.some((m) => m.type === "permissionResolved" && m.id === "perm_v2"))
  })
})

// A subagent's row as the tracker leaves it in the store.
function subagentRow(conversationID: string, over: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "subagent:child:ses_child_ghost",
    conversationID,
    sessionID: SESSION_ID,
    childSessionID: "ses_child_ghost",
    title: "Ghost child",
    status: "running",
    startedAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  }
}

describe("ChatView harness: a failed subagent's row clears on the next turn", () => {
  it("keeps the error row until the next send, then drops it", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "first try" })
    await harness.taskStore.upsert(subagentRow(activeConversationID(), { status: "error", error: "rate limit exceeded" }))
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))
    // The turn's end leaves it: it is what tells the user the agent failed.
    expect(harness.taskStore.list().map((t) => t.status)).toEqual(["error"])

    await harness.send({ type: "send", text: "second try" })
    expect(harness.taskStore.list()).toEqual([])
  })
})

describe("ChatView harness: stale-row reconcile on conversation entry", () => {
  it("settles a ghost running row when re-entering a conversation whose session ended", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "start a turn" })
    const ghostConvID = activeConversationID()
    await harness.taskStore.upsert(subagentRow(ghostConvID))

    // Switch away mid-turn: this aborts the SSE subscription but not the
    // server-side turn, so the row stays running with nothing left to
    // settle it — the audit's ghost-row scenario.
    await harness.send({ type: "createConversation" })
    expect(harness.taskStore.list().some((t) => t.status === "running")).toBe(true)

    // By the time the user returns, the abandoned turn has ended.
    server.setSessionStatus(SESSION_ID, { type: "idle" })
    server.setSessionStatus("ses_child_ghost", { type: "idle" })
    await harness.send({ type: "openConversation", id: ghostConvID })
    await until(() =>
      harness.taskStore.list().every((t) => t.status !== "running" && t.status !== "waiting"),
    )
  })

  it("leaves rows running when the abandoned session is still busy server-side", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "long turn" })
    const ghostConvID = activeConversationID()
    await harness.send({ type: "createConversation" })

    // The still-busy branch re-registers the child into the
    // entry-reconcile's no-op subscription — pin that this leaves the
    // row alone instead of crashing or settling it.
    await harness.taskStore.upsert(subagentRow(ghostConvID))
    server.setSessionStatus(SESSION_ID, { type: "busy" })
    server.setSessionStatus("ses_child_ghost", { type: "busy" })

    const pollsBefore = server.statusPollCount()
    await harness.send({ type: "openConversation", id: ghostConvID })
    await until(() => server.statusPollCount() > pollsBefore)
    await new Promise((r) => setTimeout(r, 50))
    expect(harness.taskStore.get("subagent:child:ses_child_ghost")!.status).toBe("running")
  })
})

describe("ChatView harness: webview HTML", () => {
  it("injects the grammars base URI and lets connect-src reach it", async () => {
    const fsFiles = (vscode as unknown as { __fsFiles: Map<string, Uint8Array> }).__fsFiles
    const key = "file:///ext/dist/webview/index.html"
    fsFiles.set(key, new TextEncoder().encode("<!doctype html><html><head></head><body></body></html>"))
    try {
      const fake = makeFakeWebviewView()
      await harness.chatView.resolveWebviewView(fake.view)
      const html = (fake.view.webview as { html?: string }).html ?? ""
      // The webview fetches dist/webview/grammars/*.json lazily; both halves —
      // the injected base and the CSP allowance — must survive edits together.
      expect(html).toContain('window.__opencuiGrammarsBase="file:///ext/dist/webview/grammars"')
      expect(html).toContain("connect-src vscode-resource: data: blob:")
    } finally {
      fsFiles.delete(key)
    }
  })
})

describe("ChatView harness: model catalog", () => {
  const GPT_PROVIDER = {
    id: "openai",
    name: "OpenAI",
    models: { "gpt-5.5": { variants: { low: {}, high: {} } } },
  }

  function catalogs() {
    return harness.posted.filter((m) => m.type === "modelCatalog")
  }

  it("pushes the model catalog after the mounted handshake", async () => {
    server.setProviders([GPT_PROVIDER])
    await harness.send({ type: "mounted" })
    await until(() => catalogs().length > 0)
    const msg = catalogs()[0]!
    expect(msg.type === "modelCatalog" && msg.catalog).toEqual({
      models: [
        {
          providerID: "openai",
          modelID: "gpt-5.5",
          providerName: "OpenAI",
          variants: ["low", "high"],
          lastVariant: undefined,
        },
      ],
      recents: [],
      collapsedProviders: [],
      agents: [{ name: "default" }],
    })
  })

  it("refreshModels refetches the provider list and re-pushes the catalog", async () => {
    await harness.send({ type: "mounted" })
    await until(() => catalogs().length > 0)
    server.setProviders([GPT_PROVIDER])
    await harness.send({ type: "refreshModels" })
    await until(() =>
      catalogs().some(
        (m) => m.type === "modelCatalog" && m.catalog.models.some((e) => e.modelID === "gpt-5.5"),
      ),
    )
  })

  it("setProviderCollapsed persists without an echo and rides the next catalog push", async () => {
    server.setProviders([GPT_PROVIDER])
    await harness.send({ type: "mounted" })
    await until(() => catalogs().length > 0)
    const before = catalogs().length
    await harness.send({ type: "setProviderCollapsed", providerID: "openai", collapsed: true })
    expect(catalogs().length).toBe(before)
    await harness.send({ type: "refreshModels" })
    await until(() => catalogs().length > before)
    const last = catalogs()[catalogs().length - 1]!
    expect(last.type === "modelCatalog" && last.catalog.collapsedProviders).toEqual(["openai"])
  })

  it("setModel persists via prefs; the variant is validated against the live catalog", async () => {
    server.setProviders([GPT_PROVIDER])
    await harness.send({ type: "mounted" })
    await until(() => catalogs().length > 0)
    const setModel = vi.mocked(harness.prefs.setModel)

    await harness.send({ type: "setModel", providerID: "openai", modelID: "gpt-5.5", variant: "high" })
    expect(setModel).toHaveBeenLastCalledWith("openai", "gpt-5.5", "high")

    // Stale variant from a changed config must not persist.
    await harness.send({ type: "setModel", providerID: "openai", modelID: "gpt-5.5", variant: "bogus" })
    expect(setModel).toHaveBeenLastCalledWith("openai", "gpt-5.5", undefined)

    // All-undefined = reset to the opencode default.
    await harness.send({ type: "setModel" })
    expect(setModel).toHaveBeenLastCalledWith(undefined, undefined, undefined)
  })

  it("the catalog carries user-selectable agents only; setAgent persists via prefs", async () => {
    // Deliberately unsorted: the catalog must come back alphabetical, not in
    // the server's config-discovery order.
    server.setAgents([
      { name: "plan", mode: "primary" },
      { name: "build", mode: "primary", description: "makes changes" },
      { name: "explore", mode: "subagent" },
      { name: "title", mode: "primary" }, // internal — filtered by name
    ])
    await harness.send({ type: "mounted" })
    await until(() =>
      catalogs().some(
        (m) => m.type === "modelCatalog" && m.catalog.agents.some((a) => a.name === "build"),
      ),
    )
    const last = catalogs().at(-1)!
    expect(last.type === "modelCatalog" && last.catalog.agents).toEqual([
      { name: "build", description: "makes changes" },
      { name: "plan" },
    ])

    const setAgent = vi.mocked(harness.prefs.setAgent)
    await harness.send({ type: "setAgent", name: "plan" })
    expect(setAgent).toHaveBeenLastCalledWith("plan")

    // No name = reset to the opencode default agent.
    await harness.send({ type: "setAgent" })
    expect(setAgent).toHaveBeenLastCalledWith(undefined)
  })
})

describe("ChatView harness: each conversation's own model, effort and agent (#887)", () => {
  const OPENAI = { id: "openai", name: "OpenAI", models: { "gpt-5.5": { variants: { low: {}, high: {} } } } }
  const ANTHROPIC = { id: "anthropic", name: "Anthropic", models: { opus: { variants: { high: {} } } } }

  const selections = () => harness.posted.filter((m): m is Extract<Outbound, { type: "selection" }> => m.type === "selection")
  const shown = () => selections().at(-1)?.selection
  const sent = () => server.prompts.at(-1)!.body as { model?: unknown; variant?: string; agent?: string }

  async function mountWith(providers: Array<Record<string, unknown>>) {
    server.setProviders(providers)
    server.setAgents([{ name: "build", mode: "primary" }, { name: "plan", mode: "primary" }])
    await harness.send({ type: "mounted" })
    await until(() => harness.posted.some((m) => m.type === "modelCatalog" && m.catalog.agents.length === 2))
  }

  async function prompt(text: string) {
    const idles = harness.posted.filter((m) => m.type === "sessionIdle").length
    await harness.send({ type: "send", text })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.filter((m) => m.type === "sessionIdle").length > idles)
  }

  it("sends each conversation's prompts on what that conversation last ran on", async () => {
    await mountWith([OPENAI, ANTHROPIC])
    await harness.send({ type: "setModel", providerID: "anthropic", modelID: "opus", variant: "high" })
    await harness.send({ type: "setAgent", name: "plan" })
    await prompt("plan the change")
    const first = activeConversationID()
    expect(sent()).toMatchObject({ model: { providerID: "anthropic", modelID: "opus" }, variant: "high", agent: "plan" })

    // A new conversation starts from the last pick, and a pick there is its own business.
    await harness.send({ type: "createConversation" })
    expect(shown()).toEqual({ model: "anthropic/opus", modelVariant: "high", agent: "plan" })
    await harness.send({ type: "setModel", providerID: "openai", modelID: "gpt-5.5", variant: "low" })
    await harness.send({ type: "setAgent", name: "build" })
    await prompt("make the change")
    const second = activeConversationID()
    expect(sent()).toMatchObject({ model: { providerID: "openai", modelID: "gpt-5.5" }, variant: "low", agent: "build" })

    await harness.send({ type: "openConversation", id: first })
    expect(shown()).toEqual({ model: "anthropic/opus", modelVariant: "high", agent: "plan" })
    await prompt("and the tests")
    expect(sent()).toMatchObject({ model: { providerID: "anthropic", modelID: "opus" }, variant: "high", agent: "plan" })

    await harness.send({ type: "openConversation", id: second })
    expect(shown()).toEqual({ model: "openai/gpt-5.5", modelVariant: "low", agent: "build" })

    // A pick in a conversation that has run is that conversation's from then on, with no prompt in between.
    await harness.send({ type: "setAgent", name: "plan" })
    await harness.send({ type: "openConversation", id: first })
    await harness.send({ type: "openConversation", id: second })
    expect(shown()).toEqual({ model: "openai/gpt-5.5", modelVariant: "low", agent: "plan" })
  })

  it("keeps a conversation's choice over a reload, whatever was picked elsewhere since", async () => {
    await mountWith([OPENAI, ANTHROPIC])
    await harness.send({ type: "setModel", providerID: "anthropic", modelID: "opus", variant: "high" })
    await prompt("plan the change")
    const first = activeConversationID()
    await harness.send({ type: "createConversation" })
    await harness.send({ type: "setModel", providerID: "openai", modelID: "gpt-5.5", variant: "low" })
    await harness.send({ type: "openConversation", id: first })
    harness.disposeView()

    const next = await harness.reopen()
    await next.send({ type: "mounted" })
    const ready = next.posted.find((m): m is Extract<Outbound, { type: "ready" }> => m.type === "ready")!
    expect(ready.selection).toEqual({ model: "anthropic/opus", modelVariant: "high", agent: undefined })
  })

  it("says which model is gone, sends the next prompt on what stands in, and keeps that", async () => {
    await mountWith([OPENAI, ANTHROPIC])
    await harness.send({ type: "setModel", providerID: "anthropic", modelID: "opus", variant: "high" })
    await prompt("plan the change")
    const first = activeConversationID()
    await harness.send({ type: "createConversation" })
    await harness.send({ type: "setModel", providerID: "openai", modelID: "gpt-5.5", variant: "low" })

    // The provider is disconnected while another conversation is open.
    server.setProviders([OPENAI])
    const catalogs = harness.posted.filter((m) => m.type === "modelCatalog").length
    await harness.send({ type: "refreshModels" })
    await until(() => harness.posted.filter((m) => m.type === "modelCatalog").length > catalogs)

    await harness.send({ type: "openConversation", id: first })
    expect(shown()).toEqual({ model: "openai/gpt-5.5", modelVariant: "low", agent: undefined, unavailable: { model: "anthropic/opus" } })

    await prompt("go on")
    expect(sent()).toMatchObject({ model: { providerID: "openai", modelID: "gpt-5.5" }, variant: "low" })
    expect(shown()).toEqual({ model: "openai/gpt-5.5", modelVariant: "low", agent: undefined })
    await until(() => savedConversations().find((c) => c.id === first)?.selection?.modelID === "gpt-5.5")
  })

  // A 2.x server lists no model at the first ask after it starts (recorded
  // from 2.6.7), and a window that has not prompted yet hears of no change.
  it("asks again for the lists of a server that had none yet, and then says what is gone", async () => {
    await mountWith([OPENAI, ANTHROPIC])
    await harness.send({ type: "setModel", providerID: "anthropic", modelID: "opus", variant: "high" })
    await prompt("plan the change")
    await harness.send({ type: "setModel", providerID: "openai", modelID: "gpt-5.5", variant: "low" })
    harness.disposeView()

    server.setProviders([])
    const next = await harness.reopen()
    await next.send({ type: "mounted" })
    await until(() => next.posted.some((m) => m.type === "modelCatalog" && m.catalog.models.length === 0))
    server.setProviders([OPENAI])
    await until(() => next.posted.some((m) => m.type === "selection" && m.selection.unavailable?.model === "anthropic/opus"))
  })

  it("gives a session another client made what its prompts ran on, as it is opened from the history", async () => {
    // Recorded from 1.18.30: one prompt that named a model with an effort, and an agent.
    const recorded = JSON.parse(readFileSync(new URL("./recorded/session-selection.json", import.meta.url), "utf8")) as {
      v1: { chosen: Array<Record<string, unknown>> }
    }
    const STUB = { id: "stub", name: "Stub", models: { "stub-model": {}, "stub-v": { variants: { low: {}, high: {} } } } }
    server.setSessions([{ id: "ses_tui", title: "Started in the terminal", time: { updated: 10 } }])
    server.setSessionMessages("ses_tui", recorded.v1.chosen)
    await mountWith([STUB, OPENAI])
    await harness.send({ type: "setModel", providerID: "openai", modelID: "gpt-5.5", variant: "low" })

    await harness.send({ type: "importSession", sessionID: "ses_tui" })
    await until(() => shown()?.model === "stub/stub-v")
    expect(shown()).toEqual({ model: "stub/stub-v", modelVariant: "high", agent: "plan" })
    await until(() => savedConversations().find((c) => c.sessionID === "ses_tui")?.selection?.modelID === "stub-v")

    // What was picked last is still where a new conversation starts.
    await harness.send({ type: "createConversation" })
    expect(shown()).toEqual({ model: "openai/gpt-5.5", modelVariant: "low", agent: undefined })
  })
})

describe("ChatView harness: external session interop", () => {
  it("lists top-level unbound server sessions and adopts one on importSession", async () => {
    server.setSessions([
      { id: "ses_tui", title: "TUI refactor", time: { created: 1, updated: 2000 } },
      { id: "ses_kid", parentID: "ses_tui", title: "subagent", time: { updated: 3000 } },
    ])
    server.setSessionMessages("ses_tui", [
      { info: { id: "msg_u1", role: "user", sessionID: "ses_tui" }, parts: [{ type: "text", text: "refactor this" }] },
      {
        info: { id: "msg_a1", role: "assistant", sessionID: "ses_tui" },
        parts: [
          {
            type: "tool",
            callID: "call_1",
            tool: "edit",
            state: { status: "completed", title: "edit", input: { filePath: "/ws/a.ts" }, output: "ok" },
          },
          { type: "text", text: "done" },
        ],
      },
    ])
    await harness.send({ type: "mounted" })

    // The mounted handshake fetches the session list; the child session and
    // (later) bound sessions never reach the wire.
    await until(() =>
      harness.posted.some(
        (m) => m.type === "conversations" && (m.external ?? []).some((s) => s.id === "ses_tui"),
      ),
    )
    const withExternal = harness.posted.filter((m) => m.type === "conversations" && m.external?.length)
    const external = withExternal.at(-1)!.type === "conversations" ? withExternal.at(-1)!.external : undefined
    expect(external).toEqual([{ id: "ses_tui", title: "TUI refactor", updatedAt: 2000 }])

    await harness.send({ type: "importSession", sessionID: "ses_tui" })

    // Adopted: a saved conversation bound to the session, transcript rebuilt.
    const adopted = savedConversations().find((c) => c.sessionID === "ses_tui")
    expect(adopted).toBeDefined()
    expect(adopted!.title).toBe("TUI refactor")
    expect(adopted!.messages.map((m) => m.id)).toEqual(["msg_u1", "msg_a1"])
    expect(adopted!.messages[1]!.blocks.map((b) => b.type)).toEqual(["tool", "text"])
    expect(activeConversationID()).toBe(adopted!.id)

    // The restore post carries the rebuilt transcript to the webview.
    const restore = harness.posted.filter((m) => m.type === "restore").at(-1)!
    expect(restore.type === "restore" && restore.messages.map((m) => m.id)).toEqual(["msg_u1", "msg_a1"])

    // Once bound, the session drops out of the external section.
    const lastConversations = harness.posted.filter((m) => m.type === "conversations").at(-1)!
    expect(lastConversations.type === "conversations" && lastConversations.external).toEqual([])
  })

  it("importSession for an already-bound session opens the existing conversation", async () => {
    server.setSessions([{ id: "ses_tui", title: "TUI chat", time: { updated: 10 } }])
    server.setSessionMessages("ses_tui", [
      { info: { id: "msg_u1", role: "user", sessionID: "ses_tui" }, parts: [{ type: "text", text: "hi" }] },
    ])
    await harness.send({ type: "mounted" })
    await harness.send({ type: "importSession", sessionID: "ses_tui" })
    const first = savedConversations().filter((c) => c.sessionID === "ses_tui")
    expect(first).toHaveLength(1)

    // Switch away, then import the same session again — no duplicate.
    await harness.send({ type: "createConversation" })
    await harness.send({ type: "importSession", sessionID: "ses_tui" })
    const again = savedConversations().filter((c) => c.sessionID === "ses_tui")
    expect(again).toHaveLength(1)
    expect(activeConversationID()).toBe(again[0]!.id)
  })

  it("refreshSessions re-fetches the list on demand", async () => {
    await harness.send({ type: "mounted" })
    server.setSessions([{ id: "ses_late", title: "Started after mount", time: { updated: 99 } }])
    await harness.send({ type: "refreshSessions" })
    await until(() =>
      harness.posted.some(
        (m) => m.type === "conversations" && (m.external ?? []).some((s) => s.id === "ses_late"),
      ),
    )
  })

  it("asks for top-level sessions only, capped, and forwards the search query (#617)", async () => {
    server.setSessions([
      { id: "ses_a", title: "Alpha refactor", time: { updated: 30 } },
      { id: "ses_kid", parentID: "ses_a", title: "Alpha subagent", time: { updated: 40 } },
      { id: "ses_b", title: "Beta cleanup", time: { updated: 20 } },
    ])
    await harness.send({ type: "mounted" })
    await until(() => server.sessionListQueries.length >= 1)
    expect(server.sessionListQueries[0]).toMatchObject({ directory: "/ws", roots: "true", limit: "50" })
    expect(server.sessionListQueries[0]).not.toHaveProperty("search")

    await harness.send({ type: "refreshSessions", search: "beta" })
    await until(() => server.sessionListQueries.length >= 2)
    expect(server.sessionListQueries.at(-1)).toMatchObject({ roots: "true", limit: "50", search: "beta" })
    await until(() =>
      harness.posted.some(
        (m) => m.type === "conversations" && (m.external ?? []).map((s) => s.id).join() === "ses_b",
      ),
    )

    // Clearing the query drops the parameter and restores the full page.
    await harness.send({ type: "refreshSessions" })
    await until(() => server.sessionListQueries.length >= 3)
    expect(server.sessionListQueries.at(-1)).not.toHaveProperty("search")
    await until(() =>
      harness.posted.some(
        (m) => m.type === "conversations" && (m.external ?? []).map((s) => s.id).join() === "ses_a,ses_b",
      ),
    )
  })
})

describe("ChatView harness: hidden-panel attention", () => {
  it("a permission arriving while hidden badges the container and toasts once", async () => {
    const toast = vi.mocked(vscode.window.showInformationMessage)
    toast.mockClear()
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "guarded edit" })
    harness.setVisible(false)

    server.push({ type: "permission.updated", id: "perm_1", sessionID: SESSION_ID, title: "Edit file" })
    await until(() => harness.badge()?.value === 1)
    expect(toast).toHaveBeenCalledTimes(1)
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("Edit file"), "Open Panel")

    // A second pending request bumps the badge but does not stack toasts.
    server.push({ type: "permission.updated", id: "perm_2", sessionID: SESSION_ID, title: "Run command" })
    await until(() => harness.badge()?.value === 2)
    expect(toast).toHaveBeenCalledTimes(1)

    // Answering one outside the panel drops the count.
    server.push({ type: "permission.replied", sessionID: SESSION_ID, permissionID: "perm_1", response: "once" })
    await until(() => harness.badge()?.value === 1)

    // Revealing the panel clears the badge — the dialog is the affordance now.
    harness.setVisible(true)
    expect(harness.badge()).toBeUndefined()

    // Hidden again: a fresh hidden stretch may toast again.
    harness.setVisible(false)
    server.push({ type: "permission.updated", id: "perm_3", sessionID: SESSION_ID, title: "Third ask" })
    await until(() => toast.mock.calls.length === 2)
  })

  it("no badge or toast while the panel is visible", async () => {
    const toast = vi.mocked(vscode.window.showInformationMessage)
    toast.mockClear()
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "guarded edit" })

    server.push({ type: "permission.updated", id: "perm_v", sessionID: SESSION_ID, title: "Edit file" })
    await until(() => harness.posted.some((m) => m.type === "permission" && m.id === "perm_v"))
    expect(harness.badge()).toBeUndefined()
    expect(toast).not.toHaveBeenCalled()
  })

  it("a question arriving while hidden badges too, and abort clears it", async () => {
    const toast = vi.mocked(vscode.window.showInformationMessage)
    toast.mockClear()
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "do the thing" })
    harness.setVisible(false)

    server.push({
      type: "question.asked",
      id: "q_1",
      sessionID: SESSION_ID,
      questions: [{ question: "Which flavor?", options: [{ label: "a" }, { label: "b" }] }],
    })
    await until(() => harness.badge()?.value === 1)
    expect(toast).toHaveBeenCalledTimes(1)

    await harness.send({ type: "abort" })
    expect(harness.badge()).toBeUndefined()
  })
})

describe("ChatView harness: reasoning parts stay out of the answer (#591)", () => {
  it("a DeepSeek-shaped turn persists thinking and answer as separate blocks", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "think first" })
    server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID } })
    const part = (id: string, type: "text" | "reasoning", text: string) => ({
      type: "message.part.updated",
      part: { id, messageID: "msg_a", sessionID: SESSION_ID, type, text },
    })
    const delta = (partID: string, delta: string) => ({
      type: "message.part.delta",
      sessionID: SESSION_ID,
      messageID: "msg_a",
      partID,
      field: "text",
      delta,
    })
    server.push(part("p_think", "reasoning", ""))
    server.push(delta("p_think", "Let me "))
    server.push(delta("p_think", "think."))
    server.push(part("p_think", "reasoning", "Let me think."))
    server.push(part("p_text", "text", ""))
    server.push(delta("p_text", "Hel"))
    server.push(delta("p_text", "lo"))
    server.push(part("p_text", "text", "Hello"))
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID, finish: "stop" } })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))

    const joined = (type: "textDelta" | "reasoningDelta") =>
      harness.posted.filter((m) => m.type === type).map((d) => ("delta" in d ? d.delta : "")).join("")
    expect(joined("reasoningDelta")).toBe("Let me think.")
    expect(joined("textDelta")).toBe("Hello")

    await harness.chatView.flushPersist()
    const [active] = savedConversations()
    expect(active!.messages[1]!.blocks).toEqual([
      { type: "reasoning", text: "Let me think." },
      { type: "text", text: "Hello" },
    ])
  })
})

describe("ChatView harness: replies go through the v2 routes (#609)", () => {
  it("a permission reply posts to /permission/{requestID}/reply with the reply and directory", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "guarded edit" })
    server.push({ type: "permission.asked", id: "perm_v2", sessionID: SESSION_ID, title: "Edit file" })
    await until(() => harness.posted.some((m) => m.type === "permission" && m.id === "perm_v2"))

    // "always" is kept by the panel and reaches the server as "once" (#619);
    // the other answers are forwarded as given.
    await harness.send({ type: "permissionReply", id: "perm_v2", response: "reject" })
    await until(() => server.permissionReplies.length === 1)
    expect(server.permissionReplies[0]).toEqual({ requestID: "perm_v2", body: { reply: "reject" }, directory: "/ws" })
    // The per-session route is deprecated on opencode 1.18.30.
    expect(server.legacyPermissionResponds).toEqual([])
  })

  it("question reply and reject post to /question/{requestID}/reply and /reject with the directory", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "ask me" })
    const ask = (id: string) =>
      server.push({
        type: "question.asked",
        id,
        sessionID: SESSION_ID,
        questions: [{ question: "Which flavor?", options: [{ label: "a" }, { label: "b" }] }],
      })

    ask("q_reply")
    await until(() => harness.posted.some((m) => m.type === "question" && m.id === "q_reply"))
    await harness.send({ type: "questionReply", id: "q_reply", answers: [["a"]] })
    await until(() => server.questionReplies.length === 1)
    expect(server.questionReplies[0]).toEqual({
      requestID: "q_reply",
      action: "reply",
      body: { answers: [["a"]] },
      directory: "/ws",
    })

    ask("q_reject")
    await until(() => harness.posted.some((m) => m.type === "question" && m.id === "q_reject"))
    await harness.send({ type: "questionReject", id: "q_reject" })
    await until(() => server.questionReplies.length === 2)
    expect(server.questionReplies[1]).toMatchObject({ requestID: "q_reject", action: "reject", directory: "/ws" })
  })
})

describe("ChatView harness: saved permission rules (#619)", () => {
  const ask = (id: string, permission: string, patterns: string[], always: string[]) =>
    server.push({ type: "permission.asked", id, sessionID: SESSION_ID, permission, patterns, always, metadata: {} })
  const asked = (id: string) => harness.posted.some((m) => m.type === "permission" && m.id === id)
  const rulesPosts = () =>
    harness.posted.filter((m): m is Extract<Outbound, { type: "permissionRules" }> => m.type === "permissionRules")
  const savedRules = () => (harness.workspaceState.get(PERMISSION_RULES_KEY) ?? []) as PermissionRuleInfo[]

  it("Allow always keeps the rule in the panel, tells the server once, and answers the next covered ask", async () => {
    await harness.send({ type: "mounted" })
    // The mount handshake reports the (empty) rule list.
    expect(rulesPosts().at(-1)).toEqual({ type: "permissionRules", rules: [] })
    await harness.send({ type: "send", text: "run git" })

    ask("perm_1", "bash", ["git status"], ["git *"])
    await until(() => asked("perm_1"))
    expect(harness.posted.find((m) => m.type === "permission" && m.id === "perm_1")).toMatchObject({
      pattern: ["git status"],
      always: ["git *"],
    })

    await harness.send({ type: "permissionReply", id: "perm_1", response: "always" })
    await until(() => server.permissionReplies.length === 1)
    expect(server.permissionReplies[0]).toMatchObject({ requestID: "perm_1", body: { reply: "once" } })
    expect(savedRules()).toMatchObject([{ permission: "bash", pattern: "git *" }])
    expect(rulesPosts().at(-1)!.rules).toMatchObject([{ permission: "bash", pattern: "git *" }])

    // The next ask the rule covers is answered without a dialog.
    ask("perm_2", "bash", ["git log --oneline"], ["git *"])
    await until(() => server.permissionReplies.length === 2)
    expect(server.permissionReplies[1]).toMatchObject({ requestID: "perm_2", body: { reply: "once" } })
    expect(asked("perm_2")).toBe(false)

    // Other permissions and uncovered patterns still ask.
    ask("perm_3", "edit", ["*"], ["*"])
    await until(() => asked("perm_3"))
    ask("perm_4", "bash", ["rm -rf dist"], ["rm *"])
    await until(() => asked("perm_4"))
    expect(server.permissionReplies).toHaveLength(2)
  })

  it("puts an earlier request back on the card once the later one is answered (#780)", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "two commands at once" })
    const shown = () => harness.posted.flatMap((m) => (m.type === "permission" ? [m.id] : []))

    ask("perm_a", "bash", ["git status"], ["git *"])
    await until(() => asked("perm_a"))
    ask("perm_b", "bash", ["ls"], ["ls *"])
    await until(() => asked("perm_b"))

    await harness.send({ type: "permissionReply", id: "perm_b", response: "once" })
    expect(shown()).toEqual(["perm_a", "perm_b", "perm_a"])
    await harness.send({ type: "permissionReply", id: "perm_a", response: "once" })
    expect(shown()).toHaveLength(3)
  })

  it("removing a rule surfaces the ask again", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "run git" })
    ask("perm_1", "bash", ["git status"], ["git *"])
    await until(() => asked("perm_1"))
    await harness.send({ type: "permissionReply", id: "perm_1", response: "always" })
    await until(() => savedRules().length === 1)

    await harness.send({ type: "removePermissionRule", id: savedRules()[0]!.id })
    expect(savedRules()).toEqual([])
    expect(rulesPosts().at(-1)!.rules).toEqual([])

    ask("perm_2", "bash", ["git status"], ["git *"])
    await until(() => asked("perm_2"))
  })

  it("a new rule answers the other asks already waiting that it covers", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "run git" })
    ask("perm_a", "bash", ["git status"], ["git *"])
    ask("perm_b", "bash", ["git diff"], ["git *"])
    ask("perm_c", "edit", ["*"], ["*"])
    await until(() => asked("perm_a") && asked("perm_b") && asked("perm_c"))

    await harness.send({ type: "permissionReply", id: "perm_a", response: "always" })
    await until(() => server.permissionReplies.length === 2)
    expect(server.permissionReplies.map((r) => r.requestID).sort()).toEqual(["perm_a", "perm_b"])
    expect(server.permissionReplies.every((r) => (r.body as { reply: string }).reply === "once")).toBe(true)
    expect(harness.posted.some((m) => m.type === "permissionResolved" && m.id === "perm_b")).toBe(true)
    // The edit ask is still waiting for the user.
    expect(harness.posted.some((m) => m.type === "permissionResolved" && m.id === "perm_c")).toBe(false)
    await new Promise((r) => setTimeout(r, 50))
    expect(server.permissionReplies).toHaveLength(2)
  })

  it("an ask without always saves its literal pattern, and clearPermissionRules empties the list", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "legacy" })
    // opencode <=1.17 shape: a `pattern` string and no `always`.
    server.push({
      type: "permission.updated",
      id: "perm_old",
      sessionID: SESSION_ID,
      permission: "external_directory",
      pattern: "/tmp/*",
      title: "Access /tmp",
    })
    await until(() => asked("perm_old"))
    expect(harness.posted.find((m) => m.type === "permission" && m.id === "perm_old")).toMatchObject({
      pattern: "/tmp/*",
      always: ["/tmp/*"],
    })
    await harness.send({ type: "permissionReply", id: "perm_old", response: "always" })
    await until(() => savedRules().length === 1)
    expect(savedRules()[0]).toMatchObject({ permission: "external_directory", pattern: "/tmp/*" })
    expect(server.permissionReplies[0]).toMatchObject({ requestID: "perm_old", body: { reply: "once" } })

    await harness.send({ type: "clearPermissionRules" })
    expect(savedRules()).toEqual([])
    expect(rulesPosts().at(-1)!.rules).toEqual([])
  })
})

describe("ChatView harness: catalog.updated refreshes the model catalog (#613)", () => {
  const PROVIDER = {
    id: "openai",
    name: "OpenAI",
    models: { "gpt-5.5": { variants: { low: {}, high: {} } } },
  }
  const catalogs = () => harness.posted.filter((m) => m.type === "modelCatalog")
  const commandLists = () => harness.posted.filter((m) => m.type === "commands").length

  it("re-fetches the providers and the commands once for a burst of catalog.updated events", async () => {
    await harness.send({ type: "mounted" })
    await until(() => catalogs().length > 0)
    // The subscription that carries server events opens on the first send.
    await harness.send({ type: "send", text: "hello" })
    await server.awaitClient()
    await new Promise((r) => setTimeout(r, 100))
    const fetches = server.providerFetches()
    const lists = commandLists()

    server.setProviders([PROVIDER])
    server.push({ type: "catalog.updated" })
    server.push({ type: "catalog.updated" })
    server.push({ type: "catalog.updated" })
    await until(() =>
      catalogs().some(
        (m) => m.type === "modelCatalog" && m.catalog.models.some((e) => e.modelID === "gpt-5.5"),
      ),
    )
    await new Promise((r) => setTimeout(r, 400))
    expect(server.providerFetches() - fetches).toBe(1)
    expect(commandLists() - lists).toBe(1)
  })
})


describe("ChatView.onDidUserActivity (#615)", () => {
  it("fires when the view becomes visible and when a prompt is sent, not when hidden", async () => {
    let fired = 0
    harness.chatView.onDidUserActivity(() => fired++)
    await harness.send({ type: "mounted" })
    harness.setVisible(false)
    expect(fired).toBe(0)
    harness.setVisible(true)
    expect(fired).toBe(1)
    await harness.send({ type: "send", text: "hi" })
    expect(fired).toBe(2)
  })
})

describe("ChatView harness: one history list (#660)", () => {
  beforeEach(() => {
    vi.mocked(vscode.window.showErrorMessage).mockClear()
  })

  async function boundConversation(): Promise<string> {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "hello" })
    await until(() => server.prompts.length === 1)
    const id = activeConversationID()
    expect(savedConversations().find((c) => c.id === id)?.sessionID).toBe(SESSION_ID)
    return id
  }

  it("deletes a bound session on the server before dropping the conversation", async () => {
    const id = await boundConversation()
    // The mock's session.create does not list ses_test, and its delete route
    // answers 404 for unlisted ids, so list it for the success path.
    server.setSessions([{ id: SESSION_ID, title: "Test Session", time: { updated: 5 } }])

    await harness.send({ type: "deleteConversation", id })

    expect(server.sessionDeletes).toEqual([SESSION_ID])
    expect(savedConversations().some((c) => c.id === id)).toBe(false)
    // Neither list carries the session: the server dropped it and the host
    // pruned its cached copy without waiting for a refetch.
    const last = harness.posted.filter((m) => m.type === "conversations").at(-1)!
    expect(last.type === "conversations" && last.external).toEqual([])
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
  })

  it("keeps the conversation and reports the failure when the server delete fails", async () => {
    const id = await boundConversation()
    server.setSessions([{ id: SESSION_ID, title: "Test Session", time: { updated: 5 } }])
    server.setSessionDeleteStatus(500)

    await harness.send({ type: "deleteConversation", id })

    expect(server.sessionDeletes).toEqual([SESSION_ID])
    expect(savedConversations().some((c) => c.id === id)).toBe(true)
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("Nothing was removed"))
  })

  it("treats a session the server no longer has as deleted", async () => {
    const id = await boundConversation()
    // ses_test is unlisted, so DELETE answers 404.

    await harness.send({ type: "deleteConversation", id })

    expect(server.sessionDeletes).toEqual([SESSION_ID])
    expect(savedConversations().some((c) => c.id === id)).toBe(false)
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
  })

  it("deletes an unopened server session and drops it from the list", async () => {
    server.setSessions([{ id: "ses_tui", title: "TUI chat", time: { updated: 10 } }])
    await harness.send({ type: "mounted" })
    await until(() =>
      harness.posted.some(
        (m) => m.type === "conversations" && (m.external ?? []).some((s) => s.id === "ses_tui"),
      ),
    )

    await harness.send({ type: "deleteSession", sessionID: "ses_tui" })

    expect(server.sessionDeletes).toEqual(["ses_tui"])
    expect(savedConversations().some((c) => c.sessionID === "ses_tui")).toBe(false)
    const last = harness.posted.filter((m) => m.type === "conversations").at(-1)!
    expect(last.type === "conversations" && last.external).toEqual([])
  })

  it("names the missing session when a send hits one the server no longer has", async () => {
    await boundConversation()
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))
    server.setPromptStatus(404)

    await harness.send({ type: "send", text: "again" })

    expect(server.prompts).toHaveLength(2)
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("no longer exists"))
  })
})

describe("ChatView harness: renaming across the one history list (#662)", () => {
  beforeEach(() => {
    vi.mocked(vscode.window.showErrorMessage).mockClear()
  })

  it("renames an unopened session on the server and in the list", async () => {
    server.setSessions([{ id: "ses_tui", title: "TUI chat", time: { updated: 10 } }])
    await harness.send({ type: "mounted" })
    await until(() =>
      harness.posted.some(
        (m) => m.type === "conversations" && (m.external ?? []).some((s) => s.id === "ses_tui"),
      ),
    )

    await harness.send({ type: "renameSession", sessionID: "ses_tui", title: "Renamed" })

    expect(server.sessionUpdates).toEqual([{ sessionID: "ses_tui", body: { title: "Renamed" } }])
    const last = harness.posted.filter((m) => m.type === "conversations").at(-1)!
    expect(last.type === "conversations" && last.external?.map((s) => s.title)).toEqual(["Renamed"])
    expect(savedConversations().some((c) => c.sessionID === "ses_tui")).toBe(false)
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled()
  })

  it("leaves the name and reports it when the server rename fails", async () => {
    server.setSessions([{ id: "ses_tui", title: "TUI chat", time: { updated: 10 } }])
    server.setSessionUpdateStatus(500)
    await harness.send({ type: "mounted" })
    await until(() =>
      harness.posted.some(
        (m) => m.type === "conversations" && (m.external ?? []).some((s) => s.id === "ses_tui"),
      ),
    )

    await harness.send({ type: "renameSession", sessionID: "ses_tui", title: "Renamed" })

    expect(server.sessionUpdates).toHaveLength(1)
    const last = harness.posted.filter((m) => m.type === "conversations").at(-1)!
    expect(last.type === "conversations" && last.external?.map((s) => s.title)).toEqual(["TUI chat"])
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining("name is unchanged"))
  })

  it("renaming a saved conversation also pushes the title to its bound session", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "hello" })
    await until(() => server.prompts.length === 1)
    server.setSessions([{ id: SESSION_ID, title: "Test Session", time: { updated: 5 } }])
    const id = activeConversationID()

    await harness.send({ type: "renameConversation", id, title: "Local name" })

    expect(savedConversations().find((c) => c.id === id)?.title).toBe("Local name")
    await until(() => server.sessionUpdates.length === 1)
    expect(server.sessionUpdates[0]).toEqual({ sessionID: SESSION_ID, body: { title: "Local name" } })
  })
})

describe("ChatView harness: user message ids (#706)", () => {
  it("mints distinct ids for two prompts in the same millisecond", async () => {
    await harness.send({ type: "mounted" })
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000)
    try {
      await harness.send({ type: "send", text: "first" })
      await harness.send({ type: "send", text: "second" })
    } finally {
      now.mockRestore()
    }
    const ids = harness.posted.flatMap((m) => (m.type === "userMessage" ? [m.id] : []))
    expect(ids).toHaveLength(2)
    expect(ids[0]).not.toBe(ids[1])
  })
})

describe("ChatView harness: subagent tool blocks name their dispatch call", () => {
  it("attributes a child session's tool to the task row that dispatched it", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "find the stream subscription" })
    server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID } })
    server.push({
      type: "message.part.updated",
      part: {
        id: "p_task",
        messageID: "msg_a",
        sessionID: SESSION_ID,
        type: "tool",
        callID: "call_task",
        tool: "task",
        state: { status: "running", input: { description: "Find the stream subscription", subagent_type: "explore" } },
      },
    })
    server.push({ type: "session.created", info: { id: "ses_child", parentID: SESSION_ID, title: "explore" } })
    await until(() => harness.taskStore.list().some((t) => t.childSessionID === "ses_child"))
    server.push({
      type: "message.part.updated",
      part: {
        id: "p_read",
        messageID: "msg_c",
        sessionID: "ses_child",
        type: "tool",
        callID: "call_child_read",
        tool: "read",
        state: { status: "completed", input: { filePath: "/ws/src/chat/stream.ts" }, output: "" },
      },
    })
    await until(() => harness.posted.some((m) => m.type === "tool" && m.update.callID === "call_child_read"))

    const block = harness.posted.find((m) => m.type === "tool" && m.update.callID === "call_child_read")
    expect(block?.type === "tool" ? block.actor : undefined).toMatchObject({
      kind: "subagent",
      sessionID: "ses_child",
      callID: "call_task",
    })
  })
})

// The dispatch, the child session and the request are a 2.3.2 scratch server's
// as the 2.x adapter hands them to the router, with a local stub as the model
// and shell commands set to ask. The parent's id is this test's; the main
// agent's request and the nested session are the same events with their ids
// changed. `ask` replays the request for a session.
async function launchRecordedSubagent() {
  await harness.send({ type: "mounted" })
  await harness.send({ type: "send", text: "read the readme" })
  const child = "ses_e0e8ab733ffeWv2zsFeMPezBLc"
  const message = "msg_1f175473c001e3Tq3rp0wci4Bt"
  const input = { agent: "explore", description: "Read the readme", prompt: "scenario:perm Read readme.txt and report what it says." }
  const dispatch = (state: Record<string, unknown>) =>
    server.push({ type: "message.part.updated", part: { id: "call_stub_184", sessionID: SESSION_ID, messageID: message, type: "tool", callID: "call_stub_184", tool: "subagent", state } })
  const ask = (id: string, sessionID: string) =>
    server.push({ type: "permission.asked", id, sessionID, permission: "shell", patterns: ["echo child-says-hi"], always: ["echo *"], title: "Permission needed: shell", metadata: {}, messageID: "msg_1f17548da0010j3z2TYu7Id2Xu", callID: "call_stub_185", time: { created: 1795052359455 } })
  const card = (id: string) =>
    harness.posted.find((m): m is Extract<Outbound, { type: "permission" }> => m.type === "permission" && m.id === id)

  server.push({ type: "message.updated", info: { id: message, sessionID: SESSION_ID, role: "assistant", time: { created: 1795052357440 }, modelID: "stub-1", providerID: "stub", mode: "build", parentID: "" } })
  dispatch({ status: "running", input, time: { start: 1795052357773 } })
  server.push({ type: "session.created", info: { id: child, parentID: SESSION_ID, title: "Read the readme", agent: "explore" } })
  // 2.3 returns the call at once and the subagent works on, so its request
  // arrives after the call that launched it has completed.
  dispatch({
    status: "completed",
    input,
    output: `The subagent is working in the background (sessionID: ${child}). You will receive a <subagent> message when it goes idle, and again after each later round of work.\nDO NOT sleep, poll, proactively check on its progress, or duplicate this subagent's work.\nWork on non-overlapping tasks, or briefly tell the user what you launched and end your response.\nTo send it follow-ups or change its instructions while it runs, call subagent again with this sessionID.`,
    title: "subagent",
    metadata: { sessionID: child, status: "running", truncated: false },
    time: { start: 1795052357773, end: 1795052357841 },
  })
  return { child, ask, card }
}

describe("ChatView harness: a subagent's permission request names it (#784)", () => {
  it("sends the asking subagent's kind and task with the request, and none for the main agent", async () => {
    const { child, ask, card } = await launchRecordedSubagent()
    ask("per_1f1754f1e001sdv2ve81dmi3xs", child)
    await until(() => !!card("per_1f1754f1e001sdv2ve81dmi3xs"))
    expect(card("per_1f1754f1e001sdv2ve81dmi3xs")!.subagent).toEqual({ agent: "explore", task: "Read the readme" })

    ask("per_main", SESSION_ID)
    await until(() => !!card("per_main"))
    expect(card("per_main")!.subagent).toBeUndefined()

    // Nothing ties a subagent's own subagent to a launch; it is still marked.
    server.push({ type: "session.created", info: { id: "ses_nested", parentID: child, title: "Read the readme", agent: "explore" } })
    ask("per_nested", "ses_nested")
    await until(() => !!card("per_nested"))
    expect(card("per_nested")!.subagent).toBeDefined()
    expect(card("per_nested")!.subagent).toEqual({})
  })
})

describe("ChatView harness: the row that waits is the asker's (#786)", () => {
  const rowStatus = () => harness.taskStore.list().at(-1)?.status

  it("marks the subagent's row while its request is open", async () => {
    const { child, ask, card } = await launchRecordedSubagent()
    ask("per_1f1754f1e001sdv2ve81dmi3xs", child)
    await until(() => rowStatus() === "waiting")
    const snap = harness.posted.filter((m): m is Extract<Outbound, { type: "agentsStatus" }> => m.type === "agentsStatus").at(-1)!
    expect(snap.status.tasks.map((t) => t.status)).toEqual(["waiting"])

    await until(() => !!card("per_1f1754f1e001sdv2ve81dmi3xs"))
    await harness.send({ type: "permissionReply", id: "per_1f1754f1e001sdv2ve81dmi3xs", response: "once" })
    await until(() => rowStatus() === "running")
  })
})

// The edits turn of a 1.19.6 scratch server: the turn's diff, the files before
// and after it, and two of the parts the server sent while it ran.
const recordedTurn = JSON.parse(readFileSync(new URL("./recorded/v1-turn-diff.json", import.meta.url), "utf8")) as {
  turns: { edits: { before: Record<string, { text: string } | null>; after: Record<string, { text: string } | null>; diff: unknown[] } }
  parts: { edit: { messageID: string }; patch: Record<string, unknown> }
  announced: { sent: { id: string }; first: { id: string } }
}

describe("ChatView harness: review against the file before the turn (#809)", () => {
  const turn = recordedTurn.turns.edits
  const files = (vscode as unknown as { __fsFiles: Map<string, Uint8Array> }).__fsFiles
  const onDisk = (path: string) => {
    const bytes = files.get(`file:///ws/${path}`)
    return bytes ? new TextDecoder().decode(bytes) : null
  }
  type Rows = Extract<Outbound, { type: "reviewFiles" }>
  const rows = () => harness.posted.filter((m): m is Rows => m.type === "reviewFiles").at(-1)
  const defaults = { readFile: vi.mocked(vscode.workspace.fs.readFile).getMockImplementation()!, stat: vi.mocked(vscode.workspace.fs.stat).getMockImplementation() }

  beforeEach(() => {
    files.clear()
    for (const [path, value] of Object.entries(turn.after)) if (value) files.set(`file:///ws/${path}`, new TextEncoder().encode(value.text))
    // The stub answers an empty file for a path it does not hold; a file that
    // is not there has to read as missing here.
    const missing = (uri: vscode.Uri) => !files.has(uri.toString())
    vi.mocked(vscode.workspace.fs.readFile).mockImplementation(async (uri) => {
      if (missing(uri)) throw vscode.FileSystemError.FileNotFound(uri)
      return files.get(uri.toString())!
    })
    vi.mocked(vscode.workspace.fs.stat).mockImplementation(async (uri) => {
      if (missing(uri)) throw vscode.FileSystemError.FileNotFound(uri)
      return {} as vscode.FileStat
    })
  })
  afterEach(() => {
    vi.mocked(vscode.workspace.fs.readFile).mockImplementation(defaults.readFile)
    vi.mocked(vscode.workspace.fs.stat).mockReset().mockResolvedValue({} as vscode.FileStat)
    files.clear()
  })

  /** Runs the recorded turn up to the end of the step that edited `src/sample.ts`. */
  async function runToFirstStep() {
    await harness.send({ type: "mounted" })
    server.setTurnDiff("usr_1", turn.diff)
    await harness.send({ type: "send", text: "make the edits" })
    server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
    await until(() => harness.posted.some((m) => m.type === "userMessageBackendID"))
    server.push({ type: "message.updated", info: { id: recordedTurn.parts.edit.messageID, role: "assistant", sessionID: SESSION_ID } })
    server.push({ type: "message.part.updated", part: recordedTurn.parts.edit })
    server.push({ type: "message.part.updated", part: recordedTurn.parts.patch })
    await until(() => (rows()?.files.length ?? 0) > 0)
  }

  /** Undo waits for this (#814). */
  async function endTurn() {
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => rows()!.undoWaits === false)
  }

  // The overwrite of notes.md and the shell's changes to shell.txt and
  // doomed.txt are in no tool result; the turn's diff has them.
  it("lists every file the turn changed while the turn is still running", async () => {
    await runToFirstStep()
    expect(harness.posted.some((m) => m.type === "sessionIdle")).toBe(false)
    expect(server.turnDiffQueries.at(-1)).toMatchObject({ messageID: "usr_1", directory: "/ws" })
    expect(rows()!.files).toEqual([
      { path: "created.txt", kind: "created", additions: 3, deletions: 0 },
      { path: "doomed.txt", kind: "deleted", additions: 0, deletions: 1 },
      { path: "notes.md", kind: "updated", additions: 2, deletions: 2 },
      { path: "shell.txt", kind: "updated", additions: 1, deletions: 0 },
      { path: "src/sample.ts", kind: "updated", additions: 2, deletions: 3 },
    ])
    // Each file under the names tool results use for it: relative to the
    // workspace and absolute.
    expect(rows()!.tracked).toEqual(["created.txt", "doomed.txt", "notes.md", "shell.txt", "src/sample.ts"].flatMap((path) => [path, `/ws/${path}`]))
  })

  // The edit tool's own result describes src/sample.ts too. Left pending, the
  // card would list the file a second time once the before-copy lets it go.
  it("settles what tool results say about a file it holds", async () => {
    await runToFirstStep()
    await until(() => harness.posted.some((m) => m.type === "reviewHunkState"))
    const settled = harness.posted.filter((m): m is Extract<Outbound, { type: "reviewHunkState" }> => m.type === "reviewHunkState")
    expect(settled.every((m) => m.state === "accepted" && m.key.includes("src/sample.ts"))).toBe(true)
    // A mark is saved when it is set, with no message changing beside it (#864).
    await harness.chatView.flushPersist()
    expect(savedConversations()[0]!.reviewHunks).toEqual(Object.fromEntries(settled.map((m) => [m.key, "accepted"])))
  })

  // The other way round the card had no row for the file between the two
  // messages, and the row was gone for a moment.
  it("lists a file from its before-copy before it settles the tool results for it (#825)", async () => {
    await runToFirstStep()
    await until(() => harness.posted.some((m) => m.type === "reviewHunkState"))
    const listed = harness.posted.findIndex((m) => m.type === "reviewFiles" && m.tracked.includes("src/sample.ts"))
    expect(listed).toBeGreaterThanOrEqual(0)
    expect(listed).toBeLessThan(harness.posted.findIndex((m) => m.type === "reviewHunkState"))
  })

  it("Undo removes a created file and restores a deleted one; Keep settles a file where it stands", async () => {
    await runToFirstStep()
    await endTurn()
    await harness.send({ type: "reviewFile", path: "created.txt", action: "rejected" })
    expect(onDisk("created.txt")).toBeNull()
    await harness.send({ type: "reviewFile", path: "doomed.txt", action: "rejected" })
    expect(onDisk("doomed.txt")).toBe(turn.before["doomed.txt"]!.text)
    await harness.send({ type: "reviewFile", path: "notes.md", action: "accepted" })
    expect(onDisk("notes.md")).toBe(turn.after["notes.md"]!.text)
    await until(() => rows()!.files.length === 2)
    expect(rows()!.files.map((file) => file.path)).toEqual(["shell.txt", "src/sample.ts"])
  })

  // The agent works from the files as it wrote them (#814).
  it("holds Undo back until the turn ends, and lets Keep through", async () => {
    await runToFirstStep()
    expect(rows()!.undoWaits).toBe(true)
    await harness.send({ type: "reviewFile", path: "created.txt", action: "rejected" })
    expect(onDisk("created.txt")).toBe(turn.after["created.txt"]!.text)
    await harness.send({ type: "reviewFile", path: "notes.md", action: "accepted" })
    await until(() => rows()!.files.length === 4)
    expect(rows()!.files.map((file) => file.path)).toContain("created.txt")

    await endTurn()
    await harness.send({ type: "reviewFile", path: "created.txt", action: "rejected" })
    expect(onDisk("created.txt")).toBeNull()
  })

  // With no diff from the server (no git repository), the card lists the file
  // from the edit tool's result, and its Undo takes the older path.
  it("holds Undo back for a file listed from tool results too", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "make the edits" })
    server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
    await until(() => harness.posted.some((m) => m.type === "userMessageBackendID"))
    server.push({ type: "message.updated", info: { id: recordedTurn.parts.edit.messageID, role: "assistant", sessionID: SESSION_ID } })
    server.push({ type: "message.part.updated", part: recordedTurn.parts.edit })
    await until(() => harness.posted.some((m) => m.type === "tool"))
    vi.mocked(vscode.window.showWarningMessage).mockClear()
    const undo = { type: "reviewAllInChange", source: recordedTurn.parts.edit.messageID, path: "/ws/src/sample.ts", action: "rejected" } as const
    const answered = () => harness.posted.some((m) => m.type === "reviewHunkState" && m.state === "rejected") || vi.mocked(vscode.window.showWarningMessage).mock.calls.length > 0
    await harness.send(undo)
    expect(answered()).toBe(false)

    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))
    // That path writes through a document.
    const document = { uri: vscode.Uri.file("/ws/src/sample.ts"), getText: () => turn.after["src/sample.ts"]!.text, positionAt: (offset: number) => new vscode.Position(0, offset) }
    vi.mocked(vscode.workspace.openTextDocument).mockResolvedValueOnce(document as unknown as vscode.TextDocument)
    await harness.send(undo)
    expect(answered()).toBe(true)
  })

  // The rows themselves are tested in review-editor-rows.test.ts, and one
  // change at a time in review-baselines.test.ts; this is a row's click
  // reaching the review, and the card following.
  it("acts on one change from its row in the editor", async () => {
    const workspace = vscode.workspace as unknown as { textDocuments: unknown[] }
    const sample = vscode.Uri.file("/ws/src/sample.ts")
    const created = vscode.Uri.file("/ws/created.txt")
    const text = { sample: turn.after["src/sample.ts"]!.text, created: turn.after["created.txt"]!.text }
    workspace.textDocuments = [
      { uri: sample, version: 4, getText: () => text.sample },
      { uri: created, version: 2, getText: () => text.created },
    ]
    try {
      await runToFirstStep()
      const row = () => rows()!.files.find((file) => file.path === "src/sample.ts")
      const lenses = vi.mocked(vscode.languages.registerCodeLensProvider).mock.calls.at(-1)![1]
      const undoCommands = () => (lenses.provideCodeLenses(workspace.textDocuments[0] as vscode.TextDocument, {} as vscode.CancellationToken) as vscode.CodeLens[]).map((lens) => lens.command!.command).filter((command) => command === "" || command === UNDO_CHANGE)
      const redrawn = vi.fn()
      lenses.onDidChangeCodeLenses!(redrawn)
      // The agent is working: the rows offer no Undo.
      expect(undoCommands()).toEqual(["", ""])

      const [rewrite] = editorChanges(turn.before["src/sample.ts"]!.text, text.sample)
      // A row drawn on an older text of the document answers for nothing.
      await harness.chatView.review.settleChange(sample.toString(), 3, rewrite!, "accepted")
      await new Promise((r) => setTimeout(r, 150))
      expect(row()).toMatchObject({ additions: 2, deletions: 3 })
      expect(redrawn).not.toHaveBeenCalled()
      await harness.chatView.review.settleChange(sample.toString(), 4, rewrite!, "accepted")
      await until(() => row()?.additions === 0)
      expect(row()).toMatchObject({ additions: 0, deletions: 2 })
      expect(redrawn).toHaveBeenCalledTimes(1)

      const [whole] = editorChanges(null, text.created)
      await harness.chatView.review.settleChange(created.toString(), 2, whole!, "rejected")
      expect(onDisk("created.txt")).toBe(text.created)
      await endTurn()
      // The turn's end redraws the rows, now with Undo.
      expect(redrawn).toHaveBeenCalledTimes(2)
      expect(undoCommands()).toEqual([UNDO_CHANGE])
      await harness.chatView.review.settleChange(created.toString(), 2, whole!, "rejected")
      expect(onDisk("created.txt")).toBeNull()
    } finally {
      workspace.textDocuments = []
    }
  })

  // What an editor is to the review's commands (#816): a file, and where the cursor is.
  const fileUri = (path: string) => vscode.Uri.file(`/ws/${path}`)
  const activeEditor = vscode.window as unknown as { activeTextEditor?: unknown }
  const editorOf = (path: string, line = 0) => ({
    document: { uri: fileUri(path), version: 1, languageId: "plaintext", getText: () => onDisk(path) ?? "" },
    selection: new vscode.Selection(new vscode.Position(line, 0), new vscode.Position(line, 0)),
    revealRange: vi.fn(),
  })

  // The documents are tested in review-before-documents.test.ts; this is the
  // review's commands opening them, and the review keeping them current.
  describe("a file's diff against its before-copy (#816)", () => {
    afterEach(() => {
      activeEditor.activeTextEditor = undefined
    })

    it("opens a file's diff against its before-copy, and the diff follows the review", async () => {
      await runToFirstStep()
      const sample = fileUri("src/sample.ts")
      const diffs = () =>
        vi.mocked(vscode.commands.executeCommand).mock.calls.filter(([command]) => command === "vscode.diff").map(([, left, right, title, options]) => ({ left: left as vscode.Uri, right: String(right), title, line: (options as { selection?: vscode.Range }).selection?.start.line }))
      const opened = diffs().length
      // From a change's row: the file and the change's line.
      await harness.chatView.review.openDiff(sample.toString(), 18)
      expect(diffs().at(-1)).toMatchObject({ right: sample.toString(), title: "sample.ts (changes by opencode)", line: 18 })
      const { left } = diffs().at(-1)!
      const provider = vi.mocked(vscode.workspace.registerTextDocumentContentProvider).mock.calls.at(-1)![1]
      expect(provider.provideTextDocumentContent(left, {} as vscode.CancellationToken)).toBe(turn.before["src/sample.ts"]!.text)

      // From an editor's title: the file, then the editor it is in, which is no line.
      activeEditor.activeTextEditor = editorOf("src/sample.ts", 14)
      await harness.chatView.review.openDiff(sample, { groupId: 1, editorIndex: 0 })
      expect(diffs().at(-1)).toMatchObject({ title: "sample.ts (changes by opencode)", line: 14 })
      // A file the review does not hold has no diff.
      await harness.chatView.review.openDiff(fileUri("README.md"))
      expect(diffs()).toHaveLength(opened + 2)

      // Kept, the file reads the same on both sides.
      const reread = vi.fn()
      provider.onDidChange!(reread)
      await harness.send({ type: "reviewFile", path: "src/sample.ts", action: "accepted" })
      expect(reread).toHaveBeenCalledWith(left)
      expect(provider.provideTextDocumentContent(left, {} as vscode.CancellationToken)).toBe(turn.after["src/sample.ts"]!.text)
    })


    // Opening the file answered "could not open doomed.txt as text".
    it("shows what a deleted file held when its row in the card is clicked", async () => {
      await runToFirstStep()
      vi.mocked(vscode.window.showWarningMessage).mockClear()
      await harness.send({ type: "openReviewChange", change: { source: "review", path: "doomed.txt", kind: "deleted", additions: 0, deletions: 1, patch: "" } })
      const [command, left, right, title] = vi.mocked(vscode.commands.executeCommand).mock.calls.findLast(([name]) => name === "vscode.diff")!
      expect([command, title]).toEqual(["vscode.diff", "doomed.txt (deleted by opencode)"])
      const provider = vi.mocked(vscode.workspace.registerTextDocumentContentProvider).mock.calls.at(-1)![1]
      const read = (uri: unknown) => provider.provideTextDocumentContent(uri as vscode.Uri, {} as vscode.CancellationToken)
      expect([read(left), read(right)]).toEqual([turn.before["doomed.txt"]!.text, ""])
      expect(vscode.window.showWarningMessage).not.toHaveBeenCalled()
      // A file that is still there opens as itself, as it always has.
      const diffs = () => vi.mocked(vscode.commands.executeCommand).mock.calls.filter(([name]) => name === "vscode.diff").length
      const opened = diffs()
      await harness.send({ type: "openReviewChange", change: { source: "review", path: "notes.md", kind: "updated", additions: 2, deletions: 2, patch: "" } })
      expect(diffs()).toBe(opened)
    })
  })

  // The count, the context and the steps are tested in
  // review-editor-navigation.test.ts; this is the review feeding them and the
  // editor title's commands reaching the review.
  describe("from the editor's title and the status bar (#816)", () => {
    type Item = { name?: string; text: string; shown: boolean }
    const item = () => vi.mocked(vscode.window.createStatusBarItem).mock.results.map((result) => result.value as unknown as Item).findLast((entry) => entry.name === "OpenCode Panel: Changes to Review")!
    const pendingUris = () => vi.mocked(vscode.commands.executeCommand).mock.calls.findLast(([command, key]) => command === "setContext" && key === "opencui.review.pendingUris")?.[2]
    afterEach(() => {
      activeEditor.activeTextEditor = undefined
      vi.mocked(vscode.workspace.openTextDocument).mockReset()
      vi.mocked(vscode.window.showTextDocument).mockReset()
      vi.mocked(vscode.commands.executeCommand).mockReset()
    })

    it("counts the changes, and keeps or undoes a whole file, Undo only once the turn has ended", async () => {
      await runToFirstStep()
      // Two changes in notes.md, two in src/sample.ts, one for each other file.
      await until(() => item().text === "$(diff) 7 changes to review")
      expect(item().shown).toBe(true)
      // The deleted file has no editor whose title could show the buttons.
      expect(pendingUris()).toEqual(["created.txt", "notes.md", "shell.txt", "src/sample.ts"].map((path) => fileUri(path).toString()))

      await harness.chatView.review.settleEditorFile(fileUri("created.txt"), "rejected")
      expect(onDisk("created.txt")).toBe(turn.after["created.txt"]!.text)
      await harness.chatView.review.settleEditorFile(fileUri("notes.md"), "accepted")
      await until(() => item().text === "$(diff) 5 changes to review")
      expect(pendingUris()).not.toContain(fileUri("notes.md").toString())

      await endTurn()
      await harness.chatView.review.settleEditorFile(fileUri("created.txt"), "rejected")
      expect(onDisk("created.txt")).toBeNull()
      // Run by name the command has no file: it is the active editor's, and
      // in the file's diff either side stands for the file.
      await harness.chatView.review.openDiff(fileUri("shell.txt"))
      const [, beforeSide] = vi.mocked(vscode.commands.executeCommand).mock.calls.findLast(([command]) => command === "vscode.diff")!
      activeEditor.activeTextEditor = { ...editorOf("shell.txt"), document: { uri: beforeSide } }
      await harness.chatView.review.settleEditorFile(undefined, "accepted")
      await until(() => item().text === "$(diff) 3 changes to review")
      expect(rows()!.files.map((file) => file.path)).toEqual(["doomed.txt", "src/sample.ts"])
    })


    it("goes from change to change in the card's order, the deleted file's diff among them", async () => {
      await runToFirstStep()
      // An opened diff has its right side as the active editor.
      vi.mocked(vscode.commands.executeCommand).mockImplementation((async (command: string, _left: unknown, right: vscode.Uri, title: string) => {
        if (command === "vscode.diff") activeEditor.activeTextEditor = { ...editorOf("doomed.txt"), document: { uri: right }, title }
      }) as unknown as typeof vscode.commands.executeCommand)
      vi.mocked(vscode.workspace.openTextDocument).mockImplementation((async (uri: vscode.Uri) => editorOf(uri.fsPath.replace("/ws/", "")).document) as unknown as typeof vscode.workspace.openTextDocument)
      vi.mocked(vscode.window.showTextDocument).mockImplementation((async (document: vscode.TextDocument) => (activeEditor.activeTextEditor = editorOf(document.uri.fsPath.replace("/ws/", "")))) as unknown as typeof vscode.window.showTextDocument)
      const visited: string[] = []
      for (let step = 0; step < 8; step++) {
        await harness.chatView.review.navigate(1)
        const editor = activeEditor.activeTextEditor as ReturnType<typeof editorOf> & { title?: string }
        visited.push(editor.title ?? `${editor.document.uri.fsPath.replace("/ws/", "")} ${editor.selection.active.line}`)
      }
      expect(visited).toEqual(["created.txt 0", "doomed.txt (deleted by opencode)", "notes.md 2", "notes.md 4", "shell.txt 1", "src/sample.ts 9", "src/sample.ts 18", "created.txt 0"])
    })
  })

  // The marks themselves are tested in review-editor-marks.test.ts; this is
  // the review reaching them (#811).
  it("draws a file's changes in its open editor, and takes them away when the file is kept", async () => {
    const window = vscode.window as unknown as { visibleTextEditors: unknown[] }
    const text = turn.after["src/sample.ts"]!.text
    const editor = {
      document: { uri: vscode.Uri.file("/ws/src/sample.ts"), languageId: "typescript", version: 1, lineCount: text.split("\n").length, getText: () => text },
      setDecorations: vi.fn(),
    }
    window.visibleTextEditors = [editor]
    try {
      await runToFirstStep()
      const marked = () => (editor.setDecorations.mock.calls as Array<[unknown, vscode.Range[]]>).slice(-3).flatMap(([, ranges]) => ranges.map((range) => range.start.line))
      await until(() => marked().length > 0)
      // One line became two at line 9, and two lines went above line 18.
      expect(marked().sort((a, b) => a - b)).toEqual([9, 10, 18])
      await harness.send({ type: "reviewFile", path: "src/sample.ts", action: "accepted" })
      await until(() => marked().length === 0)
    } finally {
      window.visibleTextEditors = []
    }
  })

  describe("every file at once, from the card's head (#822)", () => {
    const encode = (text: string) => new TextEncoder().encode(text)
    beforeEach(() => {
      vi.mocked(vscode.window.showWarningMessage).mockClear()
      vi.mocked(vscode.window.showTextDocument).mockClear()
      vi.mocked(vscode.workspace.openTextDocument).mockClear()
    })

    // No file is in an editor here, so each is written where it lies: no
    // document is opened for it, and none is shown.
    it("undoes every file in one request once the turn has ended, opening none", async () => {
      await runToFirstStep()
      await harness.send({ type: "reviewAllFiles", action: "rejected" })
      for (const path of Object.keys(turn.after)) expect(onDisk(path), path).toBe(turn.after[path]?.text ?? null)

      await endTurn()
      await harness.send({ type: "reviewAllFiles", action: "rejected" })
      for (const path of Object.keys(turn.after)) expect(onDisk(path), path).toBe(turn.before[path]?.text ?? null)
      await until(() => rows()!.files.length === 0)
      expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled()
      expect(vscode.window.showTextDocument).not.toHaveBeenCalled()
      expect(vscode.window.showWarningMessage).not.toHaveBeenCalled()
    })

    // Three files changed behind the review, and one that cannot be written.
    // None of them keeps the others from being tried.
    it("names in one warning the files it could not undo, and undoes the rest", async () => {
      await runToFirstStep()
      await endTurn()
      for (const path of ["created.txt", "shell.txt", "src/sample.ts"]) files.set(`file:///ws/${path}`, encode("changed in another program\n"))
      const write = vi.mocked(vscode.workspace.fs.writeFile).getMockImplementation()!
      vi.mocked(vscode.workspace.fs.writeFile).mockImplementation(async (uri, content) => {
        if (uri.path.endsWith("notes.md")) throw new Error("EACCES: permission denied")
        return write(uri, content)
      })
      try {
        await harness.send({ type: "reviewAllFiles", action: "rejected" })
      } finally {
        vi.mocked(vscode.workspace.fs.writeFile).mockImplementation(write)
      }
      expect(onDisk("doomed.txt")).toBe(turn.before["doomed.txt"]!.text)
      expect(vi.mocked(vscode.window.showWarningMessage).mock.calls).toEqual([[expect.stringContaining("created.txt, notes.md, shell.txt and 1 more.")]])
      await until(() => rows()!.files.length === 4)
    })

    it("keeps every file in one request, while the turn is still running too", async () => {
      await runToFirstStep()
      await harness.send({ type: "reviewAllFiles", action: "accepted" })
      await until(() => rows()!.files.length === 0)
      for (const path of Object.keys(turn.after)) expect(onDisk(path), path).toBe(turn.after[path]?.text ?? null)
    })
  })

  it("refuses to undo a file that changed behind it, and says so", async () => {
    await runToFirstStep()
    await endTurn()
    files.set("file:///ws/created.txt", new TextEncoder().encode("edited in another program\n"))
    vi.mocked(vscode.window.showWarningMessage).mockClear()
    await harness.send({ type: "reviewFile", path: "created.txt", action: "rejected" })
    expect(onDisk("created.txt")).toBe("edited in another program\n")
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining("created.txt"))
  })

  // What a change says about who made it is seen in a real editor
  // (test/integration/review-files.test.ts): a document typed in turns
  // unsaved, which the editor says in an event of its own after the one that
  // announces the change; a document rewritten from disk stays saved; an undo
  // names its reason.
  it("takes typing during a turn for the user's and a rewrite from disk for the agent's", async () => {
    await runToFirstStep()
    const announce = vi.mocked(vscode.workspace.onDidChangeTextDocument).mock.calls.at(-1)![0] as (event: unknown) => void
    const after = turn.after["src/sample.ts"]!.text
    const sample = () => rows()!.files.find((file) => file.path === "src/sample.ts")
    // The file reads as its document does throughout, as a saved one's does:
    // a read of the turn's diff looks at the file.
    const onDiskToo = (text: string) => files.set("file:///ws/src/sample.ts", new TextEncoder().encode(text))
    const UNDO = 1 satisfies vscode.TextDocumentChangeReason
    type Told = "typed in a saved document" | "typed in an unsaved one" | "undone" | "from the disk"
    const change = async (text: string, edit: { rangeOffset: number; rangeLength: number; text: string }, told: Told) => {
      const document = { uri: vscode.Uri.file("/ws/src/sample.ts"), isDirty: told === "typed in an unsaved one", getText: () => text }
      const posts = harness.posted.length
      onDiskToo(text)
      announce({ document, reason: told === "undone" ? UNDO : undefined, contentChanges: [edit] })
      if (told === "typed in a saved document" || told === "from the disk") {
        // What the editor says next, later than the one step of the event
        // loop the view once waited (#826): the document turned unsaved, or,
        // as at the end of a revert, that it is saved.
        await new Promise((resolve) => setTimeout(resolve, 20))
        announce({ document: { ...document, isDirty: told !== "from the disk" }, reason: undefined, contentChanges: [] })
      }
      await until(() => harness.posted.slice(posts).some((m) => m.type === "reviewFiles"))
    }
    const mine = { rangeOffset: 0, rangeLength: 0, text: "// mine\n" }
    const more = { rangeOffset: 0, rangeLength: 0, text: "// more\n" }

    await change(`// mine\n${after}`, mine, "typed in a saved document")
    expect(sample()).toMatchObject({ additions: 2, deletions: 3 })
    await change(`// more\n// mine\n${after}`, more, "typed in an unsaved one")
    expect(sample()).toMatchObject({ additions: 2, deletions: 3 })
    // Undone back to the saved text, the document is saved again; the lines
    // gone are still the user's doing and no removal of the agent's.
    await change(after, { rangeOffset: 0, rangeLength: more.text.length + mine.text.length, text: "" }, "undone")
    expect(sample()).toMatchObject({ additions: 2, deletions: 3 })
    await change(`// mine\n${after}`, mine, "typed in a saved document")
    expect(sample()).toMatchObject({ additions: 2, deletions: 3 })
    await change(`// agent\n// mine\n${after}`, { rangeOffset: 0, rangeLength: 0, text: "// agent\n" }, "from the disk")
    expect(sample()).toMatchObject({ additions: 3, deletions: 3 })
    // Between turns a rewrite from disk is a revert's, or the user's from
    // outside the editor (#818). This one put the two removed lines back and
    // added a line at the end: the removal is gone, and the new line is no
    // change of the agent's. Typed, the lines put back would leave the removal
    // standing; written by the agent, the new line would count.
    await endTurn()
    // The turn's last read of its diff is over; that read takes a file that
    // reads differently for the agent's doing.
    const stored = () => {
      const key = [...files.keys()].find((name) => name.startsWith("file:///storage/review/"))
      return key ? (JSON.parse(new TextDecoder().decode(files.get(key)!)) as { turn?: string }) : undefined
    }
    await until(() => stored() !== undefined && stored()!.turn === undefined, 6000)
    const held = `// agent\n// mine\n${after}`
    const seam = held.indexOf("\n}\n\nexport function log") + 1
    const removed = "  // trailing helper\n  noop()\n"
    const pulled = `${held.slice(0, seam)}${removed}${held.slice(seam)}// pulled\n`
    const document = { uri: vscode.Uri.file("/ws/src/sample.ts"), isDirty: false, getText: () => pulled }
    onDiskToo(pulled)
    announce({
      document,
      reason: undefined,
      contentChanges: [
        { rangeOffset: seam, rangeLength: 0, text: removed },
        { rangeOffset: held.length, rangeLength: 0, text: "// pulled\n" },
      ],
    })
    await until(() => sample()?.deletions === 1)
    expect(sample()).toMatchObject({ additions: 3, deletions: 1 })
  })

  // Who made a change is known a moment after it; what is drawn on the
  // document is worked out again at once.
  it("draws the marks and the rows again as soon as a document under review changes (#826)", async () => {
    await runToFirstStep()
    const announce = vi.mocked(vscode.workspace.onDidChangeTextDocument).mock.calls.at(-1)![0] as (event: unknown) => void
    const rows = vi.fn()
    vi.mocked(vscode.languages.registerCodeLensProvider).mock.calls.at(-1)![1].onDidChangeCodeLenses!(rows)
    const text = `// agent\n${turn.after["src/sample.ts"]!.text}`
    const document = { uri: vscode.Uri.file("/ws/src/sample.ts"), languageId: "typescript", version: 2, isDirty: false, lineCount: text.split("\n").length, getText: () => text }
    const editor = { document, setDecorations: vi.fn() }
    const window = vscode.window as unknown as { visibleTextEditors: unknown[] }
    window.visibleTextEditors = [editor]
    try {
      announce({ document, reason: undefined, contentChanges: [{ rangeOffset: 0, rangeLength: 0, text: "// agent\n" }] })
      expect(rows).toHaveBeenCalled()
      // The marks are drawn a moment after they are asked for, and before the
      // change is taken for anyone's.
      await new Promise((resolve) => setTimeout(resolve, UNSAVED_WAIT_MS / 2))
      expect(editor.setDecorations).toHaveBeenCalled()
    } finally {
      window.visibleTextEditors = []
    }
  })

  it("keeps each conversation's before-copies on disk and brings them back with it", async () => {
    await runToFirstStep()
    const first = harness.posted.filter((m): m is Extract<Outbound, { type: "restore" }> => m.type === "restore").at(-1)!.conversationID
    const saved = () => [...files.keys()].find((key) => key.startsWith("file:///storage/review/"))
    await until(() => saved() !== undefined)
    const stored = JSON.parse(new TextDecoder().decode(files.get(saved()!)!)) as { entries: Array<{ path: string; before: string | null }> }
    expect(stored.entries.find((entry) => entry.path === "src/sample.ts")?.before).toBe(turn.before["src/sample.ts"]!.text)

    await harness.send({ type: "createConversation" })
    await until(() => rows()!.files.length === 0)
    await harness.send({ type: "openConversation", id: first })
    await until(() => rows()!.files.length === 5)
  })

  // /undo has the server put the turn's files back, then restores the same
  // conversation. Reading the before-copies from disk again at that point
  // brought back the rows the review had just let go.
  it("lets a file go once the server has put it back, and keeps it gone when the conversation is restored", async () => {
    await runToFirstStep()
    // The older copy has to be on disk for a reload to bring it back.
    await until(() => [...files.keys()].some((key) => key.startsWith("file:///storage/review/")))
    for (const [path, value] of Object.entries(turn.before)) {
      if (value) files.set(`file:///ws/${path}`, new TextEncoder().encode(value.text))
      else files.delete(`file:///ws/${path}`)
    }
    await harness.send({ type: "runCommand", command: "undo", arguments: "" })
    await until(() => rows()!.files.length === 0)
    await new Promise((r) => setTimeout(r, 600))
    expect(rows()!.files).toEqual([])
  })

  // What the review holds is right while one chat stays open and its turns
  // run to their end. These are the other cases (#818).
  // The setting itself and its two commands are in review-auto-keep.test.ts;
  // this is the review under it.
  describe("kept with no review (#872)", () => {
    /** The setting as it reads, with nobody told: a window that opens with it. */
    const setting = (on: boolean) => {
      vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => ({ get: (key: string) => (key === "review.autoKeep" ? on : undefined) }) as unknown as vscode.WorkspaceConfiguration)
    }
    const flip = (on: boolean) => {
      setting(on)
      harness.settingChanged("opencui.review.autoKeep")
    }
    afterEach(() => setting(false))

    const count = (type: Outbound["type"], posted = harness.posted) => posted.filter((m) => m.type === type).length
    const marks = () => harness.posted.filter((m): m is Extract<Outbound, { type: "reviewHunkState" }> => m.type === "reviewHunkState")
    const listed = (posted = harness.posted) => posted.filter((m): m is Rows => m.type === "reviewFiles")
    /** Long enough for a read of the turn's diff that is owed to have been made: 150 ms after a step, 900 ms after the turn. */
    const awhile = (ms = 400) => new Promise((r) => setTimeout(r, ms))

    async function prompt(user: string) {
      const sent = count("userMessageBackendID")
      await harness.send({ type: "send", text: "make the edits" })
      server.push({ type: "message.updated", info: { id: user, role: "user", sessionID: SESSION_ID } })
      await until(() => count("userMessageBackendID") > sent)
    }
    /**
     * The step that edited `src/sample.ts` ends. `reply` makes it a later
     * step: the recorded parts under ids of their own, the patch under
     * another hash, as each step's is.
     */
    async function stepEnds(reply?: string) {
      const steps = count("patch")
      const { edit, patch } = recordedTurn.parts
      const parts = reply ? [{ ...edit, messageID: reply, id: `${reply}_edit`, callID: `${reply}_call` }, { ...patch, messageID: reply, id: `${reply}_patch`, hash: `${reply}_hash` }] : [edit, patch]
      server.push({ type: "message.updated", info: { id: parts[0]!.messageID, role: "assistant", sessionID: SESSION_ID } })
      for (const part of parts) server.push({ type: "message.part.updated", part })
      await until(() => count("patch") > steps)
    }
    async function turnEnds() {
      const ended = count("sessionIdle")
      server.push({ type: "session.idle", sessionID: SESSION_ID })
      await until(() => count("sessionIdle") > ended)
    }
    const unchangedOnDisk = () => {
      for (const [path, value] of Object.entries(turn.after)) expect(onDisk(path)).toBe(value ? value.text : null)
    }

    it("reads no diff, lists no file, and marks what tool results say as kept", async () => {
      flip(true)
      await harness.send({ type: "mounted" })
      server.setTurnDiff("usr_1", turn.diff)
      await prompt("usr_1")
      await stepEnds()
      await turnEnds()
      await until(() => marks().length > 0)
      await awhile(1100)
      expect(server.turnDiffQueries).toEqual([])
      expect(listed().every((m) => m.files.length === 0 && m.tracked.length === 0 && m.autoKeep)).toBe(true)
      expect(marks().every((m) => m.state === "accepted" && m.key.includes("src/sample.ts"))).toBe(true)
      unchangedOnDisk()
    })

    it("tells the card at once, both ways", async () => {
      await harness.send({ type: "mounted" })
      await until(() => rows() !== undefined)
      expect(rows()!.autoKeep).toBe(false)
      flip(true)
      expect(rows()!.autoKeep).toBe(true)
      flip(false)
      expect(rows()!.autoKeep).toBe(false)
      // Another setting's change is none of the review's.
      const told = listed().length
      harness.settingChanged("opencui.model")
      expect(listed().length).toBe(told)
    })

    // A webview starts out taking the review to be on.
    it("tells a webview that has just come up before it is shown its conversation", async () => {
      setting(true)
      const next = await harness.reopen()
      await next.send({ type: "mounted" })
      const shown = next.posted.findIndex((m) => m.type === "restore")
      expect(shown).toBeGreaterThan(0)
      expect(listed(next.posted.slice(0, shown)).at(-1)).toMatchObject({ autoKeep: true })
    })

    it("turned on during a turn, keeps what waits where it stands and the rest of the turn, even once it is off again", async () => {
      await runToFirstStep()
      expect(rows()!.files).toHaveLength(5)
      // The next step's end has a read of the diff coming; it is called off.
      await stepEnds("msg_second")
      flip(true)
      expect(rows()).toMatchObject({ files: [], autoKeep: true })
      const asked = server.turnDiffQueries.length

      flip(false)
      expect(rows()).toMatchObject({ files: [], autoKeep: true })
      await stepEnds("msg_third")
      await turnEnds()
      await awhile(1100)
      expect(server.turnDiffQueries.length).toBe(asked)
      expect(rows()).toMatchObject({ files: [], autoKeep: true })
      unchangedOnDisk()
    })

    it("turned on, keeps what tool results list as waiting", async () => {
      await harness.send({ type: "mounted" })
      await prompt("usr_1")
      // No diff from the server: the card lists the file from the edit tool's result.
      await stepEnds()
      await awhile(250)
      expect(marks()).toEqual([])
      flip(true)
      expect(marks().length).toBeGreaterThan(0)
      expect(marks().every((m) => m.state === "accepted")).toBe(true)
    })

    it("turned off, keeps the turn it was on for to its end and reviews the next", async () => {
      flip(true)
      await harness.send({ type: "mounted" })
      server.setTurnDiff("usr_1", turn.diff)
      await prompt("usr_1")
      flip(false)
      await stepEnds()
      await turnEnds()
      await awhile(1100)
      expect(server.turnDiffQueries).toEqual([])
      expect(rows()).toMatchObject({ files: [], autoKeep: true })

      server.setTurnDiff("usr_2", turn.diff)
      await prompt("usr_2")
      expect(rows()!.autoKeep).toBe(false)
      await stepEnds("msg_next")
      await until(() => rows()!.files.length === 5)
      expect(server.turnDiffQueries.at(-1)).toMatchObject({ messageID: "usr_2" })
    })

    // A queued prompt is sent the moment a turn ends, sooner than the tool
    // results of that turn's last step are gone through.
    it("marks a tool result of the last moments before the card is told the review is back", async () => {
      flip(true)
      await harness.send({ type: "mounted" })
      await prompt("usr_1")
      flip(false)
      await stepEnds()
      await turnEnds()
      await prompt("usr_2")
      const back = harness.posted.findIndex((m) => m.type === "reviewFiles" && !m.autoKeep)
      expect(back).toBeGreaterThan(-1)
      const before = harness.posted.slice(0, back).filter((m) => m.type === "reviewHunkState")
      expect(before.length).toBeGreaterThan(0)
      await awhile(250)
      expect(marks()).toEqual(before)
    })

    it("leaves a turn it kept alone in the next window", async () => {
      flip(true)
      await harness.send({ type: "mounted" })
      server.setTurnDiff("usr_1", turn.diff)
      await prompt("usr_1")
      await stepEnds()
      await harness.chatView.flushPersist()
      setting(false)
      const next = await harness.reopen()
      await next.send({ type: "mounted" })
      await awhile(500)
      expect(server.turnDiffQueries).toEqual([])
      expect(listed(next.posted).every((m) => m.files.length === 0)).toBe(true)
    })

    it("leaves a turn it took over alone in the next window", async () => {
      await runToFirstStep()
      flip(true)
      await harness.chatView.flushPersist()
      const asked = server.turnDiffQueries.length
      setting(false)
      const next = await harness.reopen()
      await next.send({ type: "mounted" })
      await awhile(500)
      expect(server.turnDiffQueries.length).toBe(asked)
      expect(listed(next.posted).every((m) => m.files.length === 0)).toBe(true)
    })

    const shown = () => harness.posted.filter((m): m is Extract<Outbound, { type: "restore" }> => m.type === "restore").at(-1)!.conversationID

    // What is kept past the setting is one turn, not whatever is shown next.
    it("turned off, reviews another conversation as always", async () => {
      await runToFirstStep()
      const first = shown()
      await harness.send({ type: "createConversation" })
      await until(() => rows()!.files.length === 0)
      flip(true)
      await harness.send({ type: "send", text: "a turn of this conversation's own" })
      flip(false)
      expect(rows()!.autoKeep).toBe(true)
      await harness.send({ type: "openConversation", id: first })
      await until(() => rows()!.files.length === 5)
      expect(rows()!.autoKeep).toBe(false)
    })

    // Left while its turn ran, with files waiting and the turn not read to its end.
    it("keeps what a conversation had waiting when it is shown, and reads nothing for it", async () => {
      await runToFirstStep()
      const first = shown()
      await harness.send({ type: "createConversation" })
      await until(() => rows()!.files.length === 0)
      const asked = server.turnDiffQueries.length
      flip(true)
      const from = harness.posted.length
      await harness.send({ type: "openConversation", id: first })
      await awhile(500)
      expect(server.turnDiffQueries.length).toBe(asked)
      expect(listed(harness.posted.slice(from)).length).toBeGreaterThan(0)
      expect(listed(harness.posted.slice(from)).every((m) => m.files.length === 0)).toBe(true)
      // Kept, not hidden: it is not waiting again once the setting is off.
      flip(false)
      await awhile(250)
      expect(rows()).toMatchObject({ files: [], autoKeep: false })
      unchangedOnDisk()
    })
  })

  describe("after /undo, another chat or a reload (#818)", () => {
    const put = (contents: Record<string, { text: string } | null>) => {
      for (const [path, value] of Object.entries(contents)) {
        if (value) files.set(`file:///ws/${path}`, new TextEncoder().encode(value.text))
        else files.delete(`file:///ws/${path}`)
      }
    }
    const stored = () => {
      const key = [...files.keys()].find((name) => name.startsWith("file:///storage/review/"))
      return key ? (JSON.parse(new TextDecoder().decode(files.get(key)!)) as { entries: Array<{ path: string; before: string | null; after: string | null }>; turn?: string }) : undefined
    }
    const conversation = () => harness.posted.filter((m): m is Extract<Outbound, { type: "restore" }> => m.type === "restore").at(-1)!.conversationID
    const only = (...paths: string[]) => (turn.diff as Array<{ file: string }>).filter((file) => paths.includes(file.file))
    const created = only("created.txt")
    /** The turn, as far as its first step: the server's diff has only these files yet. */
    async function runToFirstFile(diff = created) {
      await harness.send({ type: "mounted" })
      server.setTurnDiff("usr_1", diff)
      await harness.send({ type: "send", text: "make the edits" })
      server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
      await until(() => harness.posted.some((m) => m.type === "userMessageBackendID"))
      server.push({ type: "message.updated", info: { id: recordedTurn.parts.edit.messageID, role: "assistant", sessionID: SESSION_ID } })
      server.push({ type: "message.part.updated", part: recordedTurn.parts.patch })
      await until(() => rows()?.files.length === diff.length)
    }

    it("lists nothing after /undo of a partly kept turn, and has the review back as it was after /redo", async () => {
      await runToFirstStep()
      await endTurn()
      await harness.send({ type: "reviewFile", path: "notes.md", action: "accepted" })
      await until(() => rows()!.files.length === 4)
      const held = rows()!.files
      put(turn.before)
      await harness.send({ type: "runCommand", command: "undo", arguments: "" })
      await until(() => rows()!.files.length === 0)
      put(turn.after)
      await harness.send({ type: "runCommand", command: "redo", arguments: "" })
      await until(() => rows()!.files.length === 4)
      expect(rows()!.files).toEqual(held)
    })

    // Undo then writes to the file as it reads, and puts back all but the
    // user's line (review-baselines.test.ts).
    it("reads its files again on coming back to a chat, and takes the user's edit meanwhile for no change", async () => {
      await runToFirstStep()
      await endTurn()
      // The turn has been read to its end, so what changes from here on is not the agent's.
      await until(() => stored() !== undefined && stored()!.turn === undefined, 6000)
      const first = conversation()
      await harness.send({ type: "createConversation" })
      await until(() => rows()!.files.length === 0)
      put({ "src/sample.ts": { text: `// mine\n${turn.after["src/sample.ts"]!.text}` } })
      await harness.send({ type: "openConversation", id: first })
      const sample = () => stored()?.entries.find((entry) => entry.path === "src/sample.ts")
      await until(() => sample()?.after === `// mine\n${turn.after["src/sample.ts"]!.text}`)
      expect(sample()!.before).toBe(`// mine\n${turn.before["src/sample.ts"]!.text}`)
      expect(rows()!.files.find((file) => file.path === "src/sample.ts")).toMatchObject({ additions: 2, deletions: 3 })
    })

    it("reads a turn again that another chat cut short, and holds Undo while the agent still works", async () => {
      await runToFirstFile(only("created.txt", "shell.txt"))
      const first = conversation()
      await harness.send({ type: "createConversation" })
      // The agent goes on in the server, out of the panel's sight, and writes
      // once more to a file the review already holds.
      put({ "shell.txt": { text: `${turn.after["shell.txt"]!.text}and a line more\n` } })
      server.setTurnDiff("usr_1", turn.diff)
      server.setSessionStatus(SESSION_ID, { type: "busy" })
      await harness.send({ type: "openConversation", id: first })
      await until(() => rows()!.files.length === 5)
      expect(rows()!.undoWaits).toBe(true)
      // What the file holds beyond the review's last look is the agent's.
      expect(rows()!.files.find((file) => file.path === "shell.txt")).toMatchObject({ additions: 2 })
      expect(harness.posted.some((m) => m.type === "sessionIdle")).toBe(false)

      server.setSessionStatus(SESSION_ID, { type: "idle" })
      server.push({ type: "session.idle", sessionID: SESSION_ID })
      await until(() => rows()!.undoWaits === false, 8000)
      await until(() => stored()!.turn === undefined, 4000)
    }, 20_000)

    // One of a file's two changes was kept, so the file is still under
    // review when the new turn begins, and the revert must not pass for that
    // turn's work.
    it("takes a turn back when its prompt is edited, as /undo does", async () => {
      const workspace = vscode.workspace as unknown as { textDocuments: unknown[] }
      const sample = vscode.Uri.file("/ws/src/sample.ts")
      const text = turn.after["src/sample.ts"]!.text
      workspace.textDocuments = [{ uri: sample, version: 4, isDirty: false, getText: () => text }]
      try {
        await runToFirstStep()
        await endTurn()
        await harness.chatView.review.settleChange(sample.toString(), 4, editorChanges(turn.before["src/sample.ts"]!.text, text)[0]!, "accepted")
        await until(() => rows()!.files.find((file) => file.path === "src/sample.ts")?.additions === 0)
        put(turn.before)
        const prompt = harness.posted.find((m): m is Extract<Outbound, { type: "userMessage" }> => m.type === "userMessage")!.id
        await harness.send({ type: "editMessage", id: prompt, text: "make other edits" })
        await until(() => rows()!.files.length === 0)
        await new Promise((r) => setTimeout(r, 300))
        expect(rows()!.files).toEqual([])
      } finally {
        workspace.textDocuments = []
      }
    })

    // The reads a turn's end still has coming are for that turn. Made after
    // the turn was taken back they would read the turn before it, and made
    // in another chat that chat's last turn: either way what was settled
    // long ago would be listed again.
    describe("the reads a turn's end still has coming", () => {
      /** A whole turn, every file of it kept, and a second turn that changed nothing and has just ended. */
      async function endSecondTurn() {
        await runToFirstStep()
        await endTurn()
        for (const file of rows()!.files) await harness.send({ type: "reviewFile", path: file.path, action: "accepted" })
        await until(() => rows()!.files.length === 0)
        await harness.send({ type: "send", text: "and nothing more" })
        server.push({ type: "message.updated", info: { id: "usr_2", role: "user", sessionID: SESSION_ID } })
        await until(() => harness.posted.filter((m) => m.type === "userMessageBackendID").length === 2)
        server.push({ type: "session.idle", sessionID: SESSION_ID })
        await until(() => harness.posted.filter((m) => m.type === "sessionIdle").length === 2)
      }

      it("are called off when the turn is taken back", async () => {
        await endSecondTurn()
        await harness.send({ type: "runCommand", command: "undo", arguments: "" })
        await new Promise((r) => setTimeout(r, 500))
        expect(rows()!.files).toEqual([])

        // Nor is the turn read in the next window: the mark it left is for a turn that is gone.
        await harness.chatView.flushPersist()
        expect(stored()!.turn).toBeDefined()
        const next = await harness.reopen()
        await next.send({ type: "mounted" })
        await new Promise((r) => setTimeout(r, 500))
        expect(next.posted.filter((m): m is Rows => m.type === "reviewFiles").at(-1)?.files ?? []).toEqual([])
      })

      // The server's last word on a turn can come after the turn has ended.
      it("stay owed to a chat that is left before the last of them was made", async () => {
        await runToFirstFile()
        const first = conversation()
        server.push({ type: "session.idle", sessionID: SESSION_ID })
        await until(() => harness.posted.some((m) => m.type === "sessionIdle"))
        // The read at the turn's end has been made by now, the one that gives the server its time has not.
        await new Promise((r) => setTimeout(r, 300))
        server.setTurnDiff("usr_1", turn.diff)
        await harness.send({ type: "createConversation" })
        // Past the moment that read was due: in the other chat it has nothing to read.
        await new Promise((r) => setTimeout(r, 800))
        await harness.send({ type: "openConversation", id: first })
        await until(() => rows()!.files.length === 5)
      })

      it("are called off when another chat is shown", async () => {
        await runToFirstStep()
        await endTurn()
        const first = conversation()
        await harness.send({ type: "createConversation" })
        // The first chat as one from before its changes were kept this way: nothing stored for it.
        await until(() => stored() !== undefined)
        for (const key of [...files.keys()]) if (key.startsWith("file:///storage/review/")) files.delete(key)
        await harness.send({ type: "send", text: "in the other chat" })
        server.push({ type: "message.updated", info: { id: "usr_2", role: "user", sessionID: SESSION_ID } })
        await until(() => harness.posted.filter((m) => m.type === "userMessageBackendID").length === 2)
        server.push({ type: "session.idle", sessionID: SESSION_ID })
        await until(() => harness.posted.filter((m) => m.type === "sessionIdle").length === 2)
        await harness.send({ type: "openConversation", id: first })
        await new Promise((r) => setTimeout(r, 500))
        expect(rows()!.files).toEqual([])
      })
    })

    it("writes the before-copies out before the window goes, and reads the turn again in the next one", async () => {
      await harness.send({ type: "mounted" })
      await harness.send({ type: "send", text: "make the edits" })
      const prompt = harness.posted.find((m): m is Extract<Outbound, { type: "userMessage" }> => m.type === "userMessage")!.id
      // A turn that has changed nothing yet is owed a read all the same.
      await harness.chatView.flushPersist()
      expect(stored()).toEqual({ entries: [], turn: prompt })

      server.setTurnDiff("usr_1", created)
      server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
      await until(() => harness.posted.some((m) => m.type === "userMessageBackendID"))
      server.push({ type: "message.updated", info: { id: recordedTurn.parts.edit.messageID, role: "assistant", sessionID: SESSION_ID } })
      server.push({ type: "message.part.updated", part: recordedTurn.parts.patch })
      await until(() => rows()?.files.length === 1)
      await harness.chatView.flushPersist()
      expect(stored()!.entries.map((entry) => entry.path)).toEqual(["created.txt"])
      expect(stored()!.turn).toBe(prompt)

      // The server had worked out more than the first window read.
      server.setTurnDiff("usr_1", turn.diff)
      const queries = server.turnDiffQueries.length
      const next = await harness.reopen()
      await next.send({ type: "mounted" })
      const listed = () => next.posted.filter((m): m is Rows => m.type === "reviewFiles").at(-1)?.files.length
      await until(() => listed() === 5)
      expect(server.turnDiffQueries.length).toBeGreaterThan(queries)
    })
  })

  // A 1.x server says when it has worked out what a step changed. Nothing
  // else here asks for the diff: no step has ended and the turn goes on.
  it("reads the turn's diff when the server announces it (#819)", async () => {
    const announced = recordedTurn.announced
    await harness.send({ type: "mounted" })
    server.setTurnDiff(announced.sent.id, (turn.diff as Array<{ file: string }>).filter((file) => file.file === "created.txt"))
    await harness.send({ type: "send", text: "make the edits" })
    server.push({ type: "message.updated", info: announced.sent })
    await until(() => harness.posted.some((m) => m.type === "userMessageBackendID"))
    await new Promise((r) => setTimeout(r, 250))
    expect(server.turnDiffQueries).toEqual([])
    server.push({ type: "message.updated", info: announced.first })
    await until(() => rows()?.files.length === 1)
    expect(server.turnDiffQueries.at(-1)).toMatchObject({ messageID: announced.sent.id })
  })

  it("makes the gutter marks in the colours the webview read from the theme (#821)", async () => {
    const icons = () =>
      vi.mocked(vscode.window.createTextEditorDecorationType).mock.calls.flatMap(([options]) => (options.gutterIconPath ? [Buffer.from(String(options.gutterIconPath).split("base64,")[1]!, "base64").toString()] : []))
    await harness.send({ type: "mounted" })
    const made = icons().length
    await harness.send({ type: "gutterColors", added: "#2ea043", removed: "#f85149" })
    expect(icons().slice(made).join("")).toContain('fill="#2ea043"')
    expect(icons().slice(made).join("")).toContain('fill="#f85149"')
    // What is no colour never reaches an icon.
    const then = icons().length
    await harness.send({ type: "gutterColors", added: '#2ea043"/><script>', removed: "#f85149" })
    expect(icons().length).toBe(then)
  })
})

// One turn of seven steps that each call a tool, then a reply, as a 1.19.6
// server sent it; the model was a stub with prices, so every step has a cost.
const recordedSteps = JSON.parse(readFileSync(new URL("./recorded/turn-steps.json", import.meta.url), "utf8")) as {
  v1: { events: Array<{ type: string; properties: { info: Record<string, unknown> } }> }
}

describe("ChatView harness: what a turn's steps used (#827)", () => {
  it("keeps the usage of every step with the conversation, not of the last alone", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "make the edits" })
    const replies = () => savedConversations()[0]!.messages.filter((m) => m.role === "assistant")
    const events = recordedSteps.v1.events
    const push = (from: number, to: number) => {
      for (const event of events.slice(from, to)) server.push({ type: event.type, info: { ...event.properties.info, sessionID: SESSION_ID } })
    }
    const firstReply = events.find((event) => event.properties.info.role === "assistant")!.properties.info.id
    const secondStep = events.findIndex((event) => event.properties.info.role === "assistant" && event.properties.info.id !== firstReply)

    // The first step has ended and the turn goes on: the step's usage is
    // kept, and its message is not taken for finished (a Stop still marks it).
    push(0, secondStep)
    await until(() => harness.posted.some((m) => m.type === "assistantUsage"))
    await harness.chatView.flushPersist()
    expect(replies()).toMatchObject([{ pending: true, usage: { cost: 0.00512 } }])

    push(secondStep, events.length)
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))

    const steps = [0.00512, 0.00564, 0.00616, 0.00668, 0.0072, 0.00772, 0.00824]
    expect(harness.posted.flatMap((m) => (m.type === "assistantUsage" ? [m.usage.cost] : []))).toEqual(steps)
    await harness.chatView.flushPersist()
    expect(replies().map((m) => m.usage?.cost)).toEqual([...steps, 0.00838])
  })
})

// Turns that fail before a reply is written, as a 1.19.6 server sent them
// and, through the adapter, a 2.4.1 server.
type FailedTurn = { events: Array<{ type: string; properties: Record<string, any> }> }
const refused = JSON.parse(readFileSync(new URL("./recorded/refused-prompt.json", import.meta.url), "utf8")) as {
  v1: Record<"model" | "agent" | "provider", FailedTurn>
  v2: Record<"provider", FailedTurn>
}

describe("ChatView harness: a prompt the server refuses (#831)", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const idles = () => harness.posted.filter((m) => m.type === "sessionIdle").length
  const shown = () => harness.posted.flatMap((m) => (m.type === "assistantError" ? [m.message] : []))
  const replies = () => savedConversations()[0]!.messages.filter((m) => m.role === "assistant")

  // The recorded events, as if they were about the harness's session.
  function play(turn: FailedTurn) {
    for (const { type, properties } of turn.events) {
      const about = properties.info ? { info: { ...properties.info, sessionID: SESSION_ID } } : { sessionID: SESSION_ID }
      server.push({ type, ...properties, ...about } as Parameters<typeof server.push>[0])
    }
  }

  it("goes out only once the event stream is open, and the reason ends up under it", async () => {
    server.setProviders([{ id: "anthropic", name: "Anthropic", models: { "claude-sonnet-5-5": {} } }])
    harness.prefs.get = () => ({ modelProviderID: "openai", modelID: "gpt-5.5" })
    await harness.send({ type: "mounted" })
    await until(() => harness.posted.some((m) => m.type === "modelCatalog"))
    vi.mocked(vscode.window.showErrorMessage).mockClear()

    // The server answers a refused prompt within milliseconds and repeats
    // nothing: a prompt sent before the stream is open is never heard of again.
    server.holdStreams()
    const sending = harness.send({ type: "send", text: "say hello" })
    await sleep(150)
    expect(server.prompts).toEqual([])
    server.releaseStreams()
    await sending
    expect(server.prompts).toHaveLength(1)

    play(refused.v1.model)
    await until(() => idles() > 0)
    const note = "openai/gpt-5.5 is not available on this opencode server. Pick another model and send again."
    expect(shown()).toEqual([note])
    await harness.chatView.flushPersist()
    expect(savedConversations()[0]!.messages.map((m) => [m.role, m.error])).toEqual([["user", undefined], ["assistant", note]])
    // One failure, one notification, without the thrown error's stack.
    await sleep(50)
    expect(vi.mocked(vscode.window.showErrorMessage).mock.calls.map(([text]) => text)).toEqual([
      "OpenCode Panel: Session error — Model not found: openai/gpt-5.5. Did you mean: gpt-5.5, gpt-5.5-pro, gpt-5.5-fast?",
    ])
  })

  // A 1.x server refuses an agent it does not know with errors alone.
  it("ends a turn the server refused without ever starting it", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "say hello" })
    play(refused.v1.agent)
    await until(() => idles() > 0)
    expect(shown()).toEqual(['Agent not found: "Nope". Available agents: build, explore, general, plan'])
  })

  it("leaves a turn running when the server says the session still is", async () => {
    server.setSessionStatus(SESSION_ID, { type: "busy" })
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "say hello" })
    play(refused.v1.agent)
    await until(() => server.statusPollCount() > 0)
    await sleep(100)
    expect(idles()).toBe(0)
    expect(shown()).toEqual([])
  })

  // The webview takes no new reply while a Stop settles: the turn reads Stopped.
  it("shows no error for a turn that is stopped, whether it came before the Stop or after", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "say hello" })
    vi.mocked(vscode.window.showErrorMessage).mockClear()
    play(refused.v1.agent)
    await until(() => vi.mocked(vscode.window.showErrorMessage).mock.calls.length > 0)
    await harness.send({ type: "abort" })
    play({ events: refused.v1.agent.events.slice(0, 1) })
    await sleep(50)
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => idles() === 1)
    expect(shown()).toEqual([])
  })

  it("keeps an error that came with no turn running out of the next turn", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "first" })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => idles() === 1)
    play(refused.v1.agent)
    await sleep(50)

    await harness.send({ type: "send", text: "second" })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => idles() === 2)
    expect(shown()).toEqual([])
  })

  it("keeps a turn's error out of the chat that is opened before the turn ends", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "say hello" })
    vi.mocked(vscode.window.showErrorMessage).mockClear()
    play(refused.v1.agent)
    await until(() => vi.mocked(vscode.window.showErrorMessage).mock.calls.length > 0)
    await harness.send({ type: "createConversation" })

    await harness.send({ type: "send", text: "in the new chat" })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => idles() > 0)
    expect(shown()).toEqual([])
  })

  // A 1.x server tells of the error, ends the turn, and only then closes
  // the reply with that error.
  it("shows the error of a reply the provider refused once, on that reply", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "say hello" })
    play(refused.v1.provider)
    await until(() => harness.posted.some((m) => m.type === "assistantDone"))
    await harness.chatView.flushPersist()
    expect(replies().map((m) => m.error)).toEqual(["The request was refused by the scratch provider."])
  })

  // Retry on a failed turn is an edit that changes nothing (#850). A prompt
  // refused outright left no user message on the server to take back; a
  // reply the provider refused left one.
  const promptID = () => harness.posted.flatMap((m) => (m.type === "userMessage" ? [m.id] : []))[0]!
  const transcript = () => savedConversations()[0]!.messages.map((m) => [m.role, m.error])

  it("sends a refused prompt again when asked, and drops the failed reply", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "say hello" })
    play(refused.v1.agent)
    await until(() => idles() > 0)
    await harness.chatView.flushPersist()
    expect(transcript()).toHaveLength(2)

    await harness.send({ type: "editMessage", id: promptID(), text: "say hello" })
    expect(server.reverts).toEqual([])
    expect(server.prompts).toHaveLength(2)
    await harness.chatView.flushPersist()
    expect(transcript()).toEqual([["user", undefined]])
  })

  it("takes back the turn the provider failed before sending its prompt again", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "say hello" })
    play(refused.v1.provider)
    await until(() => harness.posted.some((m) => m.type === "assistantDone") && idles() > 0)

    await harness.send({ type: "editMessage", id: promptID(), text: "say hello" })
    expect(server.reverts).toHaveLength(1)
    expect(server.prompts).toHaveLength(2)
    await harness.chatView.flushPersist()
    expect(transcript()).toEqual([["user", undefined]])
  })

  // A 2.x server closes the reply with its error first.
  it("leaves a reply that already carries its error as it is", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "say hello" })
    play(refused.v2.provider)
    await until(() => idles() > 0)
    expect(shown()).toEqual(["The request was refused by the scratch provider."])
    await harness.chatView.flushPersist()
    expect(replies().map((m) => m.error)).toEqual(["The request was refused by the scratch provider."])
  })
})

describe("ChatView harness: what is saved is what the panel showed (#864)", () => {
  const idles = () => harness.posted.filter((m) => m.type === "sessionIdle").length

  /** A turn whose reply is being written. */
  async function replying() {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "long task" })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID } })
    server.push({
      type: "message.part.updated",
      part: { id: "part_1", messageID: "msg_a", sessionID: SESSION_ID, type: "text", text: "Working" },
    })
    await until(() => harness.posted.some((m) => m.type === "textDelta"))
  }

  async function replied() {
    await replying()
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID, finish: "stop" } })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => idles() > 0)
  }

  async function saved() {
    await harness.chatView.flushPersist()
    return savedConversations()[0]!
  }

  // The panel takes no new reply while a Stop settles, so one saved then
  // showed up after a reload, empty, under the reply that reads Stopped.
  it("leaves out a reply the server starts while a Stop settles", async () => {
    await replying()
    await harness.send({ type: "abort" })
    server.push({ type: "message.updated", info: { id: "msg_b", role: "assistant", sessionID: SESSION_ID } })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => idles() > 0)

    expect((await saved()).messages.map((m) => [m.role, m.stopped])).toEqual([["user", undefined], ["assistant", true]])
  })

  it("drops a reply the server removed", async () => {
    await replied()
    server.push({ type: "message.removed", sessionID: SESSION_ID, messageID: "msg_a" })
    await until(() => harness.posted.some((m) => m.type === "messageRemoved"))

    expect((await saved()).messages.map((m) => m.role)).toEqual(["user"])
  })

  // Saving stamps the conversation's date, which is when it last ran (#760).
  it("does not take a message that changed nothing for activity", async () => {
    await replied()
    const { updatedAt } = await saved()
    // The stream drops with no turn running, and the panel is told the
    // session is idle, as it was.
    server.dropClients()
    await until(() => idles() > 1)

    expect((await saved()).updatedAt).toBe(updatedAt)
  })
})

// Whether a sound is due at all is settled in sounds.test.ts; this is the
// panel's events reaching it, and no others.
describe("ChatView harness: a sound for a request and for a turn's end (#874)", () => {
  type Sound = Extract<Outbound, { type: "sound" }>
  const sounds = () => harness.posted.filter((m): m is Sound => m.type === "sound")
  const heard = () => sounds().map((m) => m.sounds.join())
  const settings = (set: Record<string, unknown>) =>
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => ({ get: (key: string) => set[key] }) as unknown as vscode.WorkspaceConfiguration)
  const window = vscode.window as unknown as { state: { focused: boolean } }
  const ask = (id: string, permission = "bash", patterns = ["git status"], always = ["git *"]) =>
    server.push({ type: "permission.asked", id, sessionID: SESSION_ID, permission, patterns, always, metadata: {} })
  const asked = (id: string) => harness.posted.some((m) => m.type === "permission" && m.id === id)
  const idles = () => harness.posted.filter((m) => m.type === "sessionIdle").length
  const quiet = () => new Promise((r) => setTimeout(r, 150))
  /** Requests a second apart are not one burst; the clock is moved, not waited for. */
  let later = 0
  const aSecondLater = () => {
    later += 1500
  }

  beforeEach(() => {
    later = 0
    const now = Date.now.bind(Date)
    vi.spyOn(Date, "now").mockImplementation(() => now() + later)
    settings({ "sounds.enabled": true })
  })
  afterEach(() => {
    vi.mocked(Date.now).mockRestore()
    vi.mocked(vscode.workspace.getConfiguration).mockImplementation(() => ({ get: vi.fn() }) as unknown as vscode.WorkspaceConfiguration)
    window.state.focused = true
  })

  async function reply() {
    server.push({ type: "message.updated", info: { id: "usr_1", role: "user", sessionID: SESSION_ID } })
    server.push({ type: "message.updated", info: { id: "msg_a", role: "assistant", sessionID: SESSION_ID } })
    server.push({ type: "message.part.updated", part: { id: "part_1", messageID: "msg_a", sessionID: SESSION_ID, type: "text", text: "Done." } })
    await until(() => harness.posted.some((m) => m.type === "textDelta"))
  }

  it("makes none until sounds are turned on", async () => {
    settings({})
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "run git" })
    ask("perm_1")
    await until(() => asked("perm_1"))
    await harness.send({ type: "permissionReply", id: "perm_1", response: "once" })
    await reply()
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => idles() === 1)
    expect(sounds()).toEqual([])
  })

  it("sounds once for a request that waits, and not for one a saved rule answers", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "run git" })
    ask("perm_1")
    await until(() => asked("perm_1"))
    expect(sounds()).toEqual([{ type: "sound", sounds: ["permission"], volume: 0.5 }])
    // The server may say it again: after a reconnect it does.
    aSecondLater()
    ask("perm_1")
    await quiet()
    expect(heard()).toEqual(["permission"])

    await harness.send({ type: "permissionReply", id: "perm_1", response: "always" })
    await until(() => server.permissionReplies.length === 1)
    aSecondLater()
    ask("perm_2", "bash", ["git log --oneline"])
    await until(() => server.permissionReplies.length === 2)
    expect(heard()).toEqual(["permission"])
    aSecondLater()
    ask("perm_3", "edit", ["*"], ["*"])
    await until(() => asked("perm_3"))
    expect(heard()).toEqual(["permission", "permission"])
  })

  it("sounds once for requests that arrive together", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "three agents at work" })
    ask("perm_1")
    ask("perm_2", "edit", ["*"], ["*"])
    await until(() => asked("perm_2"))
    expect(heard()).toEqual(["permission"])
  })

  it("sounds for a question", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "do the thing" })
    const question = { type: "question.asked", id: "q_1", sessionID: SESSION_ID, questions: [{ question: "Which flavor?", options: [{ label: "a" }, { label: "b" }] }] } as const
    server.push(question)
    await until(() => harness.posted.some((m) => m.type === "question"))
    expect(heard()).toEqual(["question"])
    aSecondLater()
    server.push(question)
    await quiet()
    expect(heard()).toEqual(["question"])
  })

  // Ahead of the idle: at the idle the webview sends a queued prompt, and
  // it decides by its queue whether the turn was the last.
  it("sounds for a finished turn, ahead of the idle, and once though the server may report idle twice", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "say hi" })
    await reply()
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => idles() === 1)
    expect(heard()).toEqual(["done"])
    expect(harness.posted.findIndex((m) => m.type === "sound")).toBeLessThan(harness.posted.findIndex((m) => m.type === "sessionIdle"))

    aSecondLater()
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await quiet()
    expect(heard()).toEqual(["done"])
  })

  // A queued prompt's turn can end within a second of the one before it,
  // whose sound the webview left out: the second must not be taken for an echo.
  it("sounds for each of two turns that end close together", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "say hi" })
    await reply()
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => idles() === 1)
    await harness.send({ type: "send", text: "and again" })
    server.push({ type: "message.updated", info: { id: "usr_2", role: "user", sessionID: SESSION_ID } })
    server.push({ type: "message.updated", info: { id: "msg_b", role: "assistant", sessionID: SESSION_ID } })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => idles() === 2)
    expect(heard()).toEqual(["done", "done"])
  })

  // A 1.x server's provider error: the error, an idle, the reply closed with
  // the error, and a second idle (recorded).
  it("sounds failed, once, for a turn that ends in an error", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "say hello" })
    for (const { type, properties } of refused.v1.provider.events) {
      const about = properties.info ? { info: { ...properties.info, sessionID: SESSION_ID } } : { sessionID: SESSION_ID }
      server.push({ type, ...properties, ...about } as Parameters<typeof server.push>[0])
    }
    await until(() => idles() > 0)
    aSecondLater()
    await quiet()
    expect(heard()).toEqual(["failed"])
  })

  // The reply's own word is enough: the same recorded turn, with the
  // session's error left out.
  it("sounds failed for a turn whose reply closed with an error", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "say hello" })
    for (const { type, properties } of refused.v1.provider.events) {
      if (type !== "message.updated") continue
      server.push({ type, ...properties, info: { ...properties.info, sessionID: SESSION_ID } } as Parameters<typeof server.push>[0])
    }
    await until(() => harness.posted.some((m) => m.type === "assistantError"))
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => idles() === 1)
    expect(heard()).toEqual(["failed"])
  })

  it("makes none for a turn the user stopped", async () => {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "long task" })
    await reply()
    await harness.send({ type: "abort" })
    server.push({ type: "session.idle", sessionID: SESSION_ID })
    await until(() => idles() === 1)
    expect(sounds()).toEqual([])
  })

  it("can keep them for when the window is not in front or the panel is hidden", async () => {
    settings({ "sounds.enabled": true, "sounds.when": "away" })
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "run git" })
    ask("perm_1")
    await until(() => asked("perm_1"))
    expect(sounds()).toEqual([])

    aSecondLater()
    harness.setVisible(false)
    ask("perm_2", "edit", ["*"], ["*"])
    await until(() => asked("perm_2"))
    expect(heard()).toEqual(["permission"])

    aSecondLater()
    harness.setVisible(true)
    window.state.focused = false
    ask("perm_3", "webfetch", ["*"], ["*"])
    await until(() => asked("perm_3"))
    expect(heard()).toEqual(["permission", "permission"])
  })

  // The panel starts its audio at a click or key press while the sounds are on, ahead of the first sound.
  it("tells the panel whether the sounds are on, when it opens and when that setting changes", async () => {
    const told = () => harness.posted.flatMap((m) => (m.type === "soundsEnabled" ? [m.enabled] : []))
    await harness.send({ type: "mounted" })
    expect(told()).toEqual([true])
    settings({ "sounds.enabled": false })
    harness.settingChanged("opencui.sounds.volume")
    expect(told()).toEqual([true])
    harness.settingChanged("opencui.sounds.enabled")
    expect(told()).toEqual([true, false])
  })

  it("plays a test of all four from the command, and says why when the panel cannot play", async () => {
    settings({})
    await harness.send({ type: "mounted" })
    harness.chatView.sounds.test()
    expect(sounds()).toEqual([{ type: "sound", sounds: ["permission", "question", "done", "failed"], volume: 0.5, test: true }])
    vi.mocked(vscode.window.showInformationMessage).mockClear()
    await harness.send({ type: "soundBlocked" })
    expect(vi.mocked(vscode.window.showInformationMessage).mock.calls[0]![0]).toMatch(/^Click once in the OpenCode Panel/)
  })

  // Run from the Command Palette in a window where the panel was never shown.
  it("says why at once when there is no panel to play the test", () => {
    const context = { workspaceState: makeMemento(), globalState: makeMemento(), extensionUri: vscode.Uri.file("/ext"), storageUri: vscode.Uri.file("/unopened"), subscriptions: [] } as unknown as vscode.ExtensionContext
    const unopened = new ChatView(context, harness.servers, harness.prefs, {} as RecentEditsTracker, harness.taskStore)
    vi.mocked(vscode.window.showInformationMessage).mockClear()
    unopened.sounds.test()
    expect(vi.mocked(vscode.window.showInformationMessage).mock.calls[0]![0]).toMatch(/^Click once in the OpenCode Panel/)
  })
})

// A chat left while its turn was running, and what the panel shows on coming
// back to it (#884). The server's side is recorded from 1.18.30 with a
// stand-in model: what it lists for a reply still being written, what a
// stream that joins then hears to the turn's end, what it lists once the
// turn is over, and what it lists after a turn was taken back.
describe("ChatView harness: coming back to a chat left mid-turn (#884)", () => {
  type Item = { info: { id: string; role: string }; parts: Array<{ id: string; type: string; text?: string }> }
  type Heard = Array<{ type: string; properties: Record<string, unknown> }>
  const recorded = JSON.parse(readFileSync(new URL("./recorded/resume-turn.json", import.meta.url), "utf8")).v1 as {
    midStream: { listed: Item[]; heard: Heard; listedAtEnd: Item[] }
    undone: { listed: Item[]; revertedFrom: string }
  }
  // The recording's session, taken for the one the mock server opens.
  const recordedSession = (recorded.midStream.heard.find((e) => e.properties.sessionID)!.properties.sessionID as string)
  const here = <T,>(value: T): T => JSON.parse(JSON.stringify(value).split(recordedSession).join(SESSION_ID)) as T
  const { listed, heard, listedAtEnd } = here(recorded.midStream)
  const [prompt, reply] = [listed[0]!.info.id, listed[1]!.info.id]
  const openPart = listed[1]!.parts.find((part) => part.type === "text")!.id
  const whole = listedAtEnd[1]!.parts.find((part) => part.type === "text")!.text!
  const textOf = (m: SavedConversation["messages"][number] | undefined) => (m?.blocks ?? []).flatMap((b) => (b.type === "text" ? [b.text] : [])).join("")
  const savedChat = async (id: string) => {
    await harness.chatView.flushPersist()
    return savedConversations().find((c) => c.id === id)!.messages
  }

  /** A prompt with a mention, a reply that has begun, and the user gone to another chat. */
  async function leaveMidReply() {
    await harness.send({ type: "mounted" })
    await harness.send({ type: "send", text: "check @src/app.ts", mentions: ["src/app.ts"] })
    server.push({ type: "message.updated", info: { id: prompt, role: "user", sessionID: SESSION_ID } })
    await until(() => harness.posted.some((m) => m.type === "userMessageBackendID"))
    server.push({ type: "message.updated", info: { id: reply, role: "assistant", sessionID: SESSION_ID } })
    server.push({ type: "message.part.delta", sessionID: SESSION_ID, messageID: reply, partID: openPart, field: "text", delta: whole.slice(0, 40) })
    await until(() => harness.posted.some((m) => m.type === "textDelta"))
    await harness.chatView.flushPersist()
    const chat = savedConversations()[0]!.id
    await harness.send({ type: "createConversation" })
    harness.posted.length = 0
    return chat
  }
  const lastRestore = () => harness.posted.filter((m): m is Extract<Outbound, { type: "restore" }> => m.type === "restore").at(-1)!

  it("goes on with a reply still being written: one reply, live again, ending with the text the server has", async () => {
    const chat = await leaveMidReply()
    server.setSessionMessages(SESSION_ID, listed)
    server.setSessionStatus(SESSION_ID, { type: "busy" })
    await harness.send({ type: "openConversation", id: chat })
    await until(() => harness.posted.some((m) => m.type === "sessionBusy"))
    // The part is still open, so the server lists none of it: the reply
    // shows as being written, with nothing the stream would write again.
    expect(lastRestore().messages.at(-1)).toMatchObject({ id: `a_${reply}`, blocks: [], pending: true })

    for (const event of heard) server.push({ type: event.type, ...event.properties })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))
    const saved = await savedChat(chat)
    expect(saved.map((m) => [m.role, m.id])).toEqual([["user", expect.any(String)], ["assistant", `a_${reply}`]])
    expect(saved[0]!.mentions).toEqual(["src/app.ts"])
    expect(textOf(saved[1])).toBe(whole)
  })

  it("takes a reply that ended while the user was in another chat, and leaves the prompt as it was", async () => {
    const chat = await leaveMidReply()
    server.setSessionMessages(SESSION_ID, listedAtEnd)
    server.setSessionStatus(SESSION_ID, { type: "idle" })
    // Slow enough that the context ring's own read has answered by then.
    server.setStatusDelay(150)
    await harness.send({ type: "openConversation", id: chat })
    await until(() => harness.posted.filter((m) => m.type === "restore").length >= 2)
    // The transcript posted again empties the ring in the webview: it is read once more.
    await until(() => harness.posted.slice(harness.posted.lastIndexOf(lastRestore())).some((m) => m.type === "contextUsage"))
    const saved = await savedChat(chat)
    expect(saved.map((m) => [m.role, m.id])).toEqual([["user", expect.any(String)], ["assistant", `a_${reply}`]])
    expect(saved[0]!.mentions).toEqual(["src/app.ts"])
    expect(textOf(saved[1])).toBe(whole)
    expect(harness.posted.some((m) => m.type === "sessionBusy")).toBe(false)
  })

  // Both servers go on listing a turn that was taken back until the next
  // prompt, so a chat at rest takes nothing from the server's list.
  it("leaves a turn that /undo took back out when the chat is opened again", async () => {
    const turns = here(recorded.undone.listed)
    expect(turns.map((item) => item.info.id)).toContain(recorded.undone.revertedFrom)
    await harness.send({ type: "mounted" })
    for (const [n, [asked, answered]] of [[turns[0]!, turns[1]!], [turns[2]!, turns[3]!]].entries()) {
      await harness.send({ type: "send", text: n === 0 ? "hello there" : "second thing please" })
      server.push({ type: "message.updated", info: { id: asked.info.id, role: "user", sessionID: SESSION_ID } })
      await until(() => harness.posted.filter((m) => m.type === "userMessageBackendID").length === n + 1)
      server.push({ type: "message.updated", info: { id: answered.info.id, role: "assistant", sessionID: SESSION_ID } })
      server.push({ type: "message.part.updated", part: { ...answered.parts.find((part) => part.type === "text")!, messageID: answered.info.id, sessionID: SESSION_ID } })
      server.push({ type: "message.updated", info: { id: answered.info.id, role: "assistant", sessionID: SESSION_ID, finish: "stop" } })
      server.push({ type: "session.idle", sessionID: SESSION_ID })
      await until(() => harness.posted.filter((m) => m.type === "sessionIdle").length === n + 1)
    }
    const chat = savedConversations()[0]!.id
    await harness.send({ type: "runCommand", command: "undo", arguments: "" })
    expect(await savedChat(chat)).toHaveLength(2)

    server.setSessionMessages(SESSION_ID, turns)
    await harness.send({ type: "createConversation" })
    harness.posted.length = 0
    await harness.send({ type: "openConversation", id: chat })
    await new Promise((r) => setTimeout(r, 300))
    expect(await savedChat(chat)).toHaveLength(2)
    expect(harness.posted.filter((m) => m.type === "restore")).toHaveLength(1)
  })

  // A session started elsewhere (the TUI) and still running, opened from the
  // history list. A 2.x server lists its reply with the text so far, and the
  // imported reply goes by the server's id, not by the one the stream mints.
  it("goes on in the reply of a running session opened from the history list", async () => {
    const elsewhere = JSON.parse(readFileSync(new URL("./recorded/resume-turn.json", import.meta.url), "utf8")).v2.midStream as { sessionID: string; log: SessionMessageInfo[]; heard: Heard }
    const items = mapMessages(elsewhere.sessionID, "/ws", [...elsewhere.log].reverse())
    server.setSessions([{ id: elsewhere.sessionID, title: "Started in the TUI", time: { updated: 10 } }])
    server.setSessionMessages(elsewhere.sessionID, items as unknown as Array<Record<string, unknown>>)
    server.setSessionStatus(elsewhere.sessionID, { type: "busy" })
    await harness.send({ type: "mounted" })
    await harness.send({ type: "importSession", sessionID: elsewhere.sessionID })
    await until(() => harness.posted.some((m) => m.type === "sessionBusy"))
    for (const event of elsewhere.heard) server.push({ type: event.type, ...event.properties })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))
    await harness.chatView.flushPersist()
    const saved = savedConversations().find((c) => c.sessionID === elsewhere.sessionID)!.messages
    const closing = elsewhere.heard.findLast((e) => e.type === "message.part.updated")!.properties.part as { text: string }
    expect(saved.map((m) => m.role)).toEqual(["user", "assistant"])
    expect(textOf(saved[1])).toBe(closing.text)
  })

  it("stops the turn when Stop is pressed before anything more is heard of it", async () => {
    const chat = await leaveMidReply()
    server.setSessionMessages(SESSION_ID, listed)
    server.setSessionStatus(SESSION_ID, { type: "busy" })
    await harness.send({ type: "openConversation", id: chat })
    await until(() => harness.posted.some((m) => m.type === "sessionBusy"))
    await harness.send({ type: "abort" })
    await until(() => server.aborts.includes(SESSION_ID))
    expect(harness.posted.some((m) => m.type === "aborted")).toBe(true)
  })

  // Busy when first asked, over by the time the stream is open: no event
  // will say so, and the composer would stay on Stop.
  it("ends a turn that was over before the stream was open again", async () => {
    const chat = await leaveMidReply()
    server.setSessionMessages(SESSION_ID, listedAtEnd)
    server.setSessionStatus(SESSION_ID, { type: "busy" })
    const api = harness.servers.currentBackend()!.api
    const status = api.session.status.bind(api.session)
    // The caught-up transcript is posted between the two times the panel asks.
    api.session.status = (async () => {
      if (harness.posted.filter((m) => m.type === "restore").length >= 2) server.setSessionStatus(SESSION_ID, { type: "idle" })
      return status()
    }) as typeof api.session.status
    await harness.send({ type: "openConversation", id: chat })
    await until(() => harness.posted.some((m) => m.type === "sessionIdle"))
    expect(harness.posted.findIndex((m) => m.type === "sessionIdle")).toBeGreaterThan(harness.posted.findIndex((m) => m.type === "sessionBusy"))
    expect(textOf((await savedChat(chat))[1])).toBe(whole)
  })
})
