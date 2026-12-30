import { useEffect, useMemo, useReducer, useRef } from "react"
import { reportGutterColors } from "../gutter-colors"
import { playSounds, readySounds } from "../sounds"
import { vscode } from "../vscode"
import { createDeltaCoalescer } from "../delta-coalescer"
import type {
  AgentsStatusInfo,
  Attachment,
  ChatBlock,
  ChatMessage,
  CommandInfo,
  ContextUsage,
  ConversationMention,
  ConversationSummary,
  ExternalSessionSummary,
  PermissionRuleInfo,
  PermissionSubagent,
  DirEntry,
  EditorContextRef,
  FileSearchHit,
  ModelCatalogInfo,
  Outbound,
  QuestionInfo,
  ReviewChange,
  ReviewFile,
  ReviewHunkState,
  Selection,
  SessionRetryInfo,
} from "../protocol"
import { emptyTranscript, reduceTranscript, type Transcript } from "../transcript"

export type Block = ChatBlock
export type Message = ChatMessage

/**
 * A prompt the user submitted while a turn was still running. Held
 * webview-side (never crosses the wire) and flushed through the normal
 * `send` path when the session goes idle.
 */
export type QueuedMessage = {
  id: string
  text: string
  mentions?: string[]
  attachments?: Attachment[]
  conversationMentions?: ConversationMention[]
}

export type ChatState = Transcript & {
  connected: boolean
  /**
   * True while the host is deferring a `sessionIdle` because a continuation
   * is imminent (background subagents, todo-continuation toast, etc.).
   * Busy stays true; the StatusBar surfaces a "Continuing…" indicator.
   */
  continuationPending: boolean
  /**
   * opencode is waiting to retry a failed provider call. Set by
   * `sessionRetry`; the host clears it once the session shows progress,
   * and the reducer clears it on idle, Stop, and restore (#611).
   */
  retry?: SessionRetryInfo
  error?: string
  selection: Selection
  /**
   * Host-pushed model list backing the in-panel picker. Arrives on connect
   * and after every preference change; workspace-scoped like `commands`, so
   * it survives conversation resets.
   */
  modelCatalog?: ModelCatalogInfo
  conversations: ConversationSummary[]
  externalSessions: ExternalSessionSummary[]
  conversationID?: string
  /**
   * The conversation `messages` belongs to: the id of the last `restore`.
   * `conversationID` moves first, with the list, so what an empty
   * conversation draws of its own reads this one (#858).
   */
  transcriptID?: string
  contextUsage?: ContextUsage
  /** Workspace opencode commands for the `/` picker (pushed by the host). */
  commands: CommandInfo[]
  context?: EditorContextRef
  /** Pending files the host reviews against a before-copy (#809). */
  reviewFiles: ReviewFile[]
  /** Every path the host holds a before-copy for, pending or settled. */
  reviewTracked: string[]
  /** A turn is running: the host refuses Undo until it ends (#814). */
  reviewUndoWaits: boolean
  /** Changes are kept with no review (#872). The window's, not a conversation's: a `restore` leaves it. */
  reviewAutoKeep: boolean
  /**
   * Bumped only by the arms that can change what the Review panel extracts
   * from `messages`: completed tools, patches, restore, removal. Streamed
   * deltas replace `messages` on every frame, so the panel keys its
   * extraction on this instead (#603).
   */
  reviewRevision: number
  pendingPermission?: { id: string; title: string; pattern?: string | string[]; always?: string[]; subagent?: PermissionSubagent }
  /** Workspace-level, not per conversation: a `restore` leaves it (#619). */
  permissionRules: PermissionRuleInfo[]
  pendingQuestion?: { id: string; questions: QuestionInfo[] }
  agentsStatus?: AgentsStatusInfo
  /**
   * One-shot signal to set the live composer's text (host `/undo` restoring the
   * undone prompt, `/redo` clearing it). The nonce makes identical text re-apply;
   * `PromptBox` consumes it via an effect.
   */
  injectedText?: { text: string; nonce: number; mode?: "set" | "append"; mentions?: string[]; conversationMentions?: ConversationMention[] }
  injectedMention?: string
  /** Prompts submitted while busy, waiting for the session to go idle. */
  queued: QueuedMessage[]
  /**
   * Counts `sessionIdle` events. The queue flush keys off this rather than
   * `busy`, because `busy` flickers false between assistant messages inside
   * one turn (`assistantDone` → next `assistantStart`) — flushing there would
   * inject the queued prompt mid-turn. `sessionIdle` is the only end-of-turn
   * signal, and the host already defers it during pending continuations.
   */
  idleNonce: number
}

export type Action =
  | Outbound
  | { type: "clearPermission"; id: string }
  | { type: "clearQuestion"; id: string }
  | { type: "queueMessage"; message: QueuedMessage }
  | { type: "unqueueMessage"; id: string }

const initial: ChatState = {
  ...emptyTranscript,
  connected: false,
  continuationPending: false,
  selection: {},
  conversations: [],
  externalSessions: [],
  permissionRules: [],
  commands: [],
  reviewFiles: [],
  reviewTracked: [],
  reviewUndoWaits: false,
  reviewAutoKeep: false,
  reviewRevision: 0,
  queued: [],
  idleNonce: 0,
}

export { initial as initialChatState }

/**
 * What a host message does to the conversation is `reduceTranscript`'s to
 * say, shared with the host. The cases here add what is the panel's own: the
 * composer, the dock, the queue, the retry line, the review revision.
 */
export function reducer(state: ChatState, action: Action): ChatState {
  switch (action.type) {
    case "ready":
      return { ...state, connected: action.connected, selection: action.selection }
    case "connected":
      return { ...state, connected: action.connected, error: action.error }
    case "selection":
      return { ...state, selection: action.selection }
    case "modelCatalog":
      return { ...state, modelCatalog: action.catalog }
    case "contextUsage":
      return { ...state, contextUsage: action.usage }
    case "commands":
      return { ...state, commands: action.commands }
    case "setComposerText":
      return {
        ...state,
        injectedText: {
          text: action.text,
          nonce: (state.injectedText?.nonce ?? 0) + 1,
          mode: "set",
          ...(action.mentions?.length ? { mentions: action.mentions } : {}),
          ...(action.conversationMentions?.length ? { conversationMentions: action.conversationMentions } : {}),
        },
        injectedMention: action.mention,
      }
    case "appendComposerText":
      return { ...state, injectedText: { text: action.text, nonce: (state.injectedText?.nonce ?? 0) + 1, mode: "append" }, injectedMention: action.mention }
    case "conversations":
      return {
        ...state,
        conversations: action.conversations,
        conversationID: action.activeID,
        // Posts that predate a session-list fetch omit `external` — keep the
        // last known list rather than flashing the section empty.
        externalSessions: action.external ?? state.externalSessions,
      }
    case "restore":
      return {
        ...reduceTranscript(state, action),
        continuationPending: false,
        contextUsage: undefined,
        conversationID: action.conversationID,
        transcriptID: action.conversationID,
        // The host sends the conversation's own right after.
        reviewFiles: [],
        reviewTracked: [],
        reviewRevision: state.reviewRevision + 1,
        retry: undefined,
        pendingPermission: undefined,
        // The host drops the old session's activeQuestions without posting
        // questionResolved on switch, so a question left open here would
        // render forever in the new conversation's dock.
        pendingQuestion: undefined,
        // Clear any pending composer inject — a conversation switch invalidates it.
        // `/undo` posts `restore` then `setComposerText`, so its restore re-sets it.
        injectedText: undefined,
        injectedMention: undefined,
        // The queue is per-conversation: a switch (or /undo rewind) must not
        // fire the old conversation's follow-ups into the restored one.
        queued: [],
      }
    case "context":
      return { ...state, context: action.ref }
    case "userMessage":
      // Sending makes any pending /undo-restore inject stale.
      return { ...reduceTranscript(state, action), injectedText: undefined, injectedMention: undefined }
    case "tool": {
      const next = reduceTranscript(state, action)
      // Extraction reads only completed tool blocks, so running/pending
      // churn (streamed bash output) leaves the review set unchanged.
      return action.update.status === "completed" ? { ...next, reviewRevision: state.reviewRevision + 1 } : next
    }
    case "patch":
      return { ...reduceTranscript(state, action), reviewRevision: state.reviewRevision + 1 }
    case "reviewFiles":
      return { ...state, reviewFiles: action.files, reviewTracked: action.tracked, reviewUndoWaits: action.undoWaits, reviewAutoKeep: action.autoKeep }
    case "aborted": {
      const next = reduceTranscript(state, action)
      // A Stop that found no turn left to stop stops nothing here either.
      if (next === state) return state
      return {
        ...next,
        retry: undefined,
        pendingPermission: undefined,
        pendingQuestion: undefined,
        // Stop means stop: a queued follow-up auto-firing right after the
        // abort would restart the very work the user just killed. Messages
        // queued AFTER this (during the drain) are deliberate and survive.
        queued: [],
      }
    }
    case "sessionBusy":
      return { ...reduceTranscript(state, action), continuationPending: false }
    case "sessionRetry":
      // Nothing will retry a turn the user just stopped; the aborted arm
      // already cleared the banner.
      if (state.aborting) return state
      return { ...state, retry: action.retry }
    case "sessionIdle":
      return {
        ...reduceTranscript(state, action),
        continuationPending: false,
        retry: undefined,
        idleNonce: state.idleNonce + 1,
      }
    case "continuationPending":
      return { ...state, continuationPending: action.pending }
    case "permission":
      // Ignore-while-aborting, like the other non-terminal events: nothing
      // will answer a permission raised mid-Stop, so no `permissionResolved`
      // is coming for it and the dialog would sit there once the session dies.
      if (state.aborting) return state
      return {
        ...state,
        pendingPermission: { id: action.id, title: action.title, pattern: action.pattern, always: action.always, subagent: action.subagent },
      }
    case "permissionResolved":
    case "clearPermission":
      // Same id guard as questions: our reply clears the dialog locally, and
      // opencode's echoing `permission.replied` lands after a new permission
      // may already be showing — dismissing that one would drop a live prompt.
      return state.pendingPermission?.id === action.id
        ? { ...state, pendingPermission: undefined }
        : state
    case "permissionRules":
      return { ...state, permissionRules: action.rules }
    case "question":
      if (state.aborting) return state
      return {
        ...state,
        pendingQuestion: { id: action.id, questions: action.questions },
      }
    case "questionResolved":
    case "clearQuestion":
      // Clear only if the resolved request matches the one we're showing —
      // a different one could have come in between (rare, but cheap to be safe).
      return state.pendingQuestion?.id === action.id
        ? { ...state, pendingQuestion: undefined }
        : state
    case "agentsStatus":
      return { ...state, agentsStatus: action.status }
    case "messageRemoved": {
      const next = reduceTranscript(state, action)
      return next.messages === state.messages ? state : { ...next, reviewRevision: state.reviewRevision + 1 }
    }
    case "queueMessage":
      return { ...state, queued: [...state.queued, action.message] }
    case "unqueueMessage":
      return { ...state, queued: state.queued.filter((q) => q.id !== action.id) }
    default:
      return reduceTranscript(state, action)
  }
}

export function useChatState() {
  const [state, dispatch] = useReducer(reducer, initial)
  const fileSearchPending = useRef(new Map<number, (hits: FileSearchHit[]) => void>())
  const listDirPending = useRef(new Map<number, (entries: DirEntry[]) => void>())
  const attachPending = useRef(
    new Map<number, (result: { attachments: Attachment[]; error?: string }) => void>(),
  )
  const nextRequestID = useRef(1)
  const nextQueueID = useRef(1)
  const queued = useRef(0)
  queued.current = state.queued.length

  useEffect(() => {
    // Streaming deltas are coalesced to one render per frame; request/response
    // messages below resolve their pending refs immediately (order-independent)
    // and bypass the queue.
    const coalescer = createDeltaCoalescer(dispatch)
    const off = vscode.onMessage((msg) => {
      if (msg.type === "fileSearchResult") {
        const resolver = fileSearchPending.current.get(msg.requestID)
        if (resolver) {
          fileSearchPending.current.delete(msg.requestID)
          resolver(msg.hits)
        }
        return
      }
      if (msg.type === "listDirResult") {
        const resolver = listDirPending.current.get(msg.requestID)
        if (resolver) {
          listDirPending.current.delete(msg.requestID)
          resolver(msg.entries)
        }
        return
      }
      if (msg.type === "attachmentResult") {
        const resolver = attachPending.current.get(msg.requestID)
        if (resolver) {
          attachPending.current.delete(msg.requestID)
          resolver({ attachments: msg.attachments, error: msg.error })
        }
        return
      }
      if (msg.type === "soundsEnabled") {
        readySounds(msg.enabled)
        return
      }
      if (msg.type === "sound") {
        // A queued prompt is sent the moment the turn ends: opencode is not
        // done, and the host does not know of the queue.
        const sounds = queued.current && !msg.test ? msg.sounds.filter((sound) => sound !== "done") : msg.sounds
        if (!sounds.length) return
        void playSounds(sounds, msg.volume).then((played) => {
          if (!played && msg.test) vscode.post({ type: "soundBlocked" })
        })
        return
      }
      coalescer.enqueue(msg as Action)
    })
    vscode.post({ type: "mounted" })
    const stopColors = reportGutterColors((colors) => vscode.post({ type: "gutterColors", ...colors }))
    return () => {
      off()
      stopColors()
    }
  }, [])

  // Identity-stable API: everything captured below is render-stable (the
  // vscode shim is a module singleton, dispatch never changes identity, the
  // request/queue counters are refs). Without the memo, every state update —
  // including every streaming frame — handed consumers fresh callbacks, and
  // the ones sitting in effect deps (searchFiles in useMentionPicker, listDir
  // in useFileBrowser) re-fired a host round-trip per render while open.
  const api = useMemo(
    () => ({
    send(text: string, mentions?: string[], attachments?: Attachment[], conversationMentions?: ConversationMention[]) {
      vscode.post({ type: "send", text, mentions, attachments, conversationMentions })
    },
    queueMessage(text: string, mentions?: string[], attachments?: Attachment[], conversationMentions?: ConversationMention[]) {
      dispatch({
        type: "queueMessage",
        message: { id: `q_${Date.now()}_${nextQueueID.current++}`, text, mentions, attachments, conversationMentions },
      })
    },
    unqueueMessage(id: string) {
      dispatch({ type: "unqueueMessage", id })
    },
    runCommand(command: string, args: string) {
      vscode.post({ type: "runCommand", command, arguments: args })
    },
    editMessage(id: string, text: string, mentions?: string[], attachments?: Attachment[], conversationMentions?: ConversationMention[]) {
      vscode.post({ type: "editMessage", id, text, mentions, attachments, conversationMentions })
    },
    searchFiles(query: string): Promise<FileSearchHit[]> {
      const requestID = nextRequestID.current++
      return new Promise<FileSearchHit[]>((resolve) => {
        fileSearchPending.current.set(requestID, resolve)
        vscode.post({ type: "fileSearch", requestID, query })
        setTimeout(() => {
          if (fileSearchPending.current.delete(requestID)) resolve([])
        }, 5000)
      })
    },
    listDir(path: string): Promise<DirEntry[]> {
      const requestID = nextRequestID.current++
      return new Promise<DirEntry[]>((resolve) => {
        listDirPending.current.set(requestID, resolve)
        vscode.post({ type: "listDir", requestID, path })
        setTimeout(() => {
          if (listDirPending.current.delete(requestID)) resolve([])
        }, 5000)
      })
    },
    attachFile(): Promise<{ attachments: Attachment[]; error?: string }> {
      const requestID = nextRequestID.current++
      return new Promise((resolve) => {
        attachPending.current.set(requestID, resolve)
        vscode.post({ type: "attachFile", requestID })
        // File-dialog can sit open for a long time; give it 5 minutes.
        setTimeout(() => {
          if (attachPending.current.delete(requestID)) resolve({ attachments: [] })
        }, 5 * 60 * 1000)
      })
    },
    abort() {
      vscode.post({ type: "abort" })
    },
    newSession() {
      vscode.post({ type: "createConversation" })
    },
    openConversation(id: string) {
      vscode.post({ type: "openConversation", id })
    },
    importSession(sessionID: string) {
      vscode.post({ type: "importSession", sessionID })
    },
    refreshSessions(search?: string) {
      vscode.post(search ? { type: "refreshSessions", search } : { type: "refreshSessions" })
    },
    renameConversation(id: string, title: string) {
      vscode.post({ type: "renameConversation", id, title })
    },
    deleteConversation(id: string) {
      vscode.post({ type: "deleteConversation", id })
    },
    deleteSession(sessionID: string) {
      vscode.post({ type: "deleteSession", sessionID })
    },
    renameSession(sessionID: string, title: string) {
      vscode.post({ type: "renameSession", sessionID, title })
    },
    apply(code: string, language?: string) {
      vscode.post({ type: "apply", code, language })
    },
    openFile(path: string) {
      vscode.post({ type: "openFile", path })
    },
    openReviewChange(change: ReviewChange) {
      vscode.post({ type: "openReviewChange", change })
    },
    reviewAllInChange(source: string, path: string, action: ReviewHunkState) {
      vscode.post({ type: "reviewAllInChange", source, path, action })
    },
    reviewFile(path: string, action: ReviewHunkState) {
      vscode.post({ type: "reviewFile", path, action })
    },
    reviewAllFiles(action: ReviewHunkState) {
      vscode.post({ type: "reviewAllFiles", action })
    },
    setAgent(name?: string) {
      vscode.post({ type: "setAgent", name })
    },
    setModel(providerID?: string, modelID?: string, variant?: string) {
      vscode.post({ type: "setModel", providerID, modelID, variant })
    },
    refreshModels() {
      vscode.post({ type: "refreshModels" })
    },
    setProviderCollapsed(providerID: string, collapsed: boolean) {
      vscode.post({ type: "setProviderCollapsed", providerID, collapsed })
    },
    replyPermission(id: string, response: "once" | "always" | "reject") {
      vscode.post({ type: "permissionReply", id, response })
      dispatch({ type: "clearPermission", id })
    },
    removePermissionRule(id: string) {
      vscode.post({ type: "removePermissionRule", id })
    },
    clearPermissionRules() {
      vscode.post({ type: "clearPermissionRules" })
    },
    replyQuestion(id: string, answers: string[][]) {
      vscode.post({ type: "questionReply", id, answers })
      dispatch({ type: "clearQuestion", id })
    },
    rejectQuestion(id: string) {
      vscode.post({ type: "questionReject", id })
      dispatch({ type: "clearQuestion", id })
    },
    openLink(url: string) {
      vscode.post({ type: "openExternal", url })
    },
    }),
    [],
  )
  return { state, ...api }
}
