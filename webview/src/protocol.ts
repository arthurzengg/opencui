/**
 * Message protocol between the VS Code extension (host) and the React webview.
 * Keep this file identical in both sides. The host imports via relative path.
 */

export type ToolStatus = "pending" | "running" | "completed" | "error"
export type ReviewHunkState = "accepted" | "rejected"

/**
 * Who produced a file change. `main` is the parent assistant session;
 * `subagent` is any child session dispatched via `task` / `call_omo_agent`
 * / etc. `sessionID` is the child opencode session for subagent rows;
 * `subagent` is the agent slug (e.g. `explore`, `hephaestus`) when omo's
 * tool metadata surfaced it. Multiple actors can contribute to the same
 * path — see `ReviewChange.actors`.
 */
export type ReviewChangeActor = {
  kind: "main" | "subagent"
  sessionID?: string
  subagent?: string
  /**
   * The parent's tool call that dispatched this subagent, when the host
   * could tie the child session to one. The trace nests the child's calls
   * under that row.
   */
  callID?: string
}

/**
 * The subagent behind a permission request (#784): its kind (`explore`) and
 * the task it was given. Both are missing for a session the host could not
 * tie to the call that launched it, which is still a subagent.
 */
export type PermissionSubagent = {
  agent?: string
  task?: string
}

export type ReviewChange = {
  source: string
  path: string
  kind: "created" | "updated" | "deleted" | "moved"
  additions: number
  deletions: number
  patch: string
  /**
   * Set when `kind === "moved"`. The pre-move path of the file. Used by
   * Undo to restore the file at its original location.
   */
  oldPath?: string
  /**
   * Absolute filesystem path reported by opencode when available
   * (apply_patch's `files[].absolutePath` / `filename` / `path` if any of
   * those is absolute). Display continues to use `path`; the host resolver
   * uses this as a preferred candidate so relative paths anchored ABOVE
   * the VS Code workspace resolve correctly without relying on the
   * ancestor-walk heuristic.
   */
  absolutePath?: string
  /**
   * Attribution for the change. Always at least one entry; aggregated
   * changes accumulate one entry per contributing actor. Older clients
   * may not set this — consumers should treat empty as "main".
   */
  actors?: ReviewChangeActor[]
}

/**
 * A pending file as the host reviews it: against the text it had before the
 * agent touched it, with counts taken from the file as it stands (#809).
 */
export type ReviewFile = {
  path: string
  kind: "created" | "updated" | "deleted"
  additions: number
  deletions: number
}

export type ToolUpdate = {
  callID: string
  tool: string
  status: ToolStatus
  title?: string
  input?: Record<string, unknown>
  metadata?: Record<string, unknown>
  output?: string
  error?: string
  /** When the call started and ended, in epoch ms, as the server recorded it. */
  time?: { start: number; end?: number }
}

export type QuestionOption = { label: string; description: string }
export type QuestionInfo = {
  question: string
  header: string
  options: QuestionOption[]
  /** Allow selecting multiple options (default false). */
  multiple?: boolean
  /** Allow typing a custom free-text answer (default true). */
  custom?: boolean
}

export type ChatBlock =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  /**
   * `actor` identifies whether the tool ran on the main session or a child
   * subagent session. Absent / `kind === "main"` means main. Subagent tool
   * blocks are appended to the dispatching parent message so review-card
   * aggregation walks them naturally.
   */
  | { type: "tool"; update: ToolUpdate; actor?: ReviewChangeActor }
  | { type: "patch"; files: string[]; diff?: string; actor?: ReviewChangeActor }
  /**
   * `dataUrl` is transient display data (image `<img>` previews): present on
   * the wire and in memory, stripped from persistence whenever `storageID`
   * points at the bytes in the host-side attachment store. Blocks persisted
   * before the store existed carry `dataUrl` and no `storageID`.
   */
  | { type: "attachment"; mime: string; filename: string; dataUrl?: string; bytes: number; storageID?: string }

export type ChatMessage = {
  id: string
  role: "user" | "assistant"
  blocks: ChatBlock[]
  ref?: EditorContextRef
  pending?: boolean
  error?: string
  usage?: UsageDelta
  backendID?: string
  /**
   * True when the user pressed Stop while this assistant message was streaming.
   * Rendered as a neutral grey "Stopped" badge instead of the red error block.
   * Distinct from `error`, which signals a real failure.
   */
  stopped?: boolean
  /**
   * True when this assistant message is opencode's compaction summary turn
   * (`AssistantMessage.summary` in the SDK). Rendered as a collapsed
   * "Conversation compacted" marker instead of a normal reply bubble.
   */
  summary?: boolean
  /**
   * @-mention paths the user originally selected when this message was sent.
   * Persisted on the message so the edit flow can preserve them — when the
   * user clicks an old user message to revise it, we know which `@path`
   * tokens in the text should still be treated as file context attachments.
   */
  mentions?: string[]
  /**
   * Past-conversation chips the user attached via the @ picker, each with
   * the label it renders as in `text`. Persisted so the edit flow can
   * restore them. Messages persisted before the pair shape carried bare id
   * arrays; the ConversationManager normalizes those to pairs at read time.
   */
  conversationMentions?: ConversationMention[]
  /**
   * Manifest of context the host attached when this turn was sent. Persisted
   * so historical messages can show what was included. Always set for new
   * messages, undefined for messages from before the manifest landed.
   */
  context?: PromptContextManifest
}

export type ConversationSummary = {
  id: string
  title: string
  updatedAt: number
}

/**
 * An opencode session that exists on the server for this project directory
 * but has no saved conversation in the panel (created by the opencode TUI,
 * web UI, or another client). `id` is the backend session ID.
 */
export type ExternalSessionSummary = {
  id: string
  title: string
  updatedAt: number
}

/**
 * An "Allow always" answer the panel keeps for itself (#619). opencode's
 * prompt path stores its own always-approvals in memory with no route to
 * list or remove them, so the host answers "once" to the server and applies
 * these rules to later asks instead.
 */
export type PermissionRuleInfo = {
  id: string
  permission: string
  pattern: string
  createdAt: number
}

/**
 * A past-conversation @-mention: the chip label exactly as it appears in the
 * message text, bound to the conversation it references. Carried as a pair
 * end to end so the edit flow restores label→id bindings by lookup —
 * reconstructing them from the text desyncs from insertion order (a chip can
 * be inserted ahead of an existing one) and from any filtered id list.
 */
export type ConversationMention = {
  label: string
  id: string
}

export type Todo = {
  content: string
  status: "pending" | "in_progress" | "completed" | "cancelled"
  priority?: string
}

export type UsageDelta = {
  model?: string
  providerID?: string
  modelID?: string
  cost?: number
  tokens?: {
    input: number
    output: number
    reasoning: number
    cacheRead?: number
    cacheWrite?: number
  }
}

export type ContextUsage = {
  tokens: number
  percent?: number
  limit?: number
  model?: string
  cost?: number
}

/**
 * What the open conversation last ran on that the server no longer lists
 * (#887): its model as `provider/modelID`, or the effort of a model that is
 * still listed, and its agent.
 */
export type UnavailableSelection = { model?: string; modelVariant?: string; agent?: string }

export type Selection = {
  agent?: string
  /** Bare `provider/modelID`, without any variant suffix. */
  model?: string
  /**
   * Selected effort/thinking variant for the current model (e.g. `high`,
   * `xhigh`, `max`). Undefined means "use the model's default variant".
   * Sent as a sibling of `model` so the StatusBar can render an Effort
   * row without re-parsing the model string.
   */
  modelVariant?: string
  /** Set while the rest of the selection stands in for something of the conversation's own that is gone. */
  unavailable?: UnavailableSelection
}

/**
 * One selectable model in the in-panel picker. Pushed by the host as part of
 * `modelCatalog` so the popover renders instantly instead of fetching
 * providers on open.
 */
export type ModelCatalogEntry = {
  providerID: string
  modelID: string
  providerName?: string
  /** Effort/thinking variant keys in the provider's declared order. */
  variants: string[]
  /**
   * Last variant the user picked for this model (per-model memory, held in
   * host preferences). Re-selecting the model restores it, so a model
   * switch never silently drops the effort tuning.
   */
  lastVariant?: string
}

/** One selectable agent for the picker's Agent chips. */
export type AgentCatalogEntry = {
  name: string
  /** Shown as the chip tooltip. */
  description?: string
}

export type ModelCatalogInfo = {
  models: ModelCatalogEntry[]
  /** `providerID/modelID` keys, most recently used first. */
  recents: string[]
  /**
   * Provider IDs whose picker group the user folded. Persisted host-side
   * and rides the catalog push like `recents`.
   */
  collapsedProviders?: string[]
  /**
   * User-selectable agents (subagents and opencode's internal agents are
   * filtered host-side). Rides on the catalog message so the picker's Agent
   * chips share the models' stale-while-revalidate refresh cycle.
   */
  agents: AgentCatalogEntry[]
}

export type EditorContextRef = {
  path?: string
  label?: string
}

/**
 * Workspace root the host is currently operating against. Undefined means no
 * folder is open — automatic context features should treat that as a no-op
 * state. Reaches the webview only as `PromptContextManifest.workspace`, pinned
 * to the turn it was built for; no standing message carries it.
 */
export type WorkspaceInfo = {
  name: string
  /** Absolute filesystem path of the workspace root. */
  root: string
  /** True for the first folder in a multi-root workspace. */
  isDefault: boolean
  /** True when this workspace is one of several open folders. */
  multiRoot: boolean
  /** Active opencode config-mode the running server was started with. */
  configMode?: "isolated" | "user"
}

export type FileSearchHit = { path: string; name: string }

/**
 * One immediate child of a folder, used by the @-picker's drill-down browser.
 * `path` is workspace-relative; folders are navigation-only (never inserted as
 * a mention), files are the selectable leaves.
 */
export type DirEntry = { name: string; path: string; kind: "file" | "folder" }

/**
 * One opencode custom command surfaced to the `/` picker. The host strips the
 * `template` (it is expanded server-side by `session.command`) and keeps only
 * what the picker renders + needs. `takesArguments` drives the smart run UX: a
 * template containing `$ARGUMENTS` waits for the user to type args, otherwise
 * the command runs the moment it is selected. `agent` is a display-only hint;
 * the agent/model actually used are read host-side from prefs at run time.
 * `allowedWhileBusy` marks commands that never touch the running session turn
 * (they open native pickers or switch conversations), so the composer lets
 * them through the busy block that swallows turn-bound commands.
 */
export type CommandInfo = { name: string; description?: string; agent?: string; takesArguments: boolean; allowedWhileBusy?: boolean }

/**
 * One agent task as the webview sees it. The host strips conversationID /
 * sessionID / messageID before sending: the webview only renders these.
 */
export type AgentsTaskInfo = {
  id: string
  /**
   * The parent's call that started a subagent, when the host knows it. The
   * trace finds the task's row by it (#796).
   */
  callID?: string
  title: string
  /**
   * Only currently-active states reach the wire. The host filters out
   * `completed` / `cancelled` in `summarizeAgentTasks` so the tasks
   * reflect "what's happening right now," not a per-chat history.
   * `error` is kept because it needs attention until cleared.
   */
  status: "running" | "waiting" | "error"
  error?: string
  startedAt: number
  /**
   * Last state-change timestamp. For terminal rows this is the
   * effective endedAt — the AgentsRow uses `updatedAt - startedAt` to
   * render a frozen total runtime instead of "X seconds since the row
   * mounted". For live rows this just keeps refreshing; the live
   * elapsed display ticks off `Date.now()` instead.
   */
  updatedAt: number
  /**
   * Subagent slug (`explore` / `librarian` / `oracle` / `hephaestus` /
   * `prometheus` / …). Set only where omo's tool metadata surfaced it.
   */
  subagent?: string
  /** Category slug like `deep`, `quick`, `ultrabrain` when the
   * subagent was dispatched via category-based routing. */
  category?: string
  /** Resolved model — same shape opencode reports on the assistant
   * message; the StatusBar will prettify it through `formatModel`. */
  model?: { providerID: string; modelID: string }
}

/**
 * opencode's `session.status` retry variant: the provider call failed with a
 * retryable error and the server is waiting to try again. `next` is the
 * epoch-ms time of the next attempt; `action` is an optional call to action
 * the server attaches to account limits (#611).
 */
export type SessionRetryInfo = {
  attempt: number
  message: string
  next: number
  action?: { title: string; message: string; label: string; link?: string }
}

/**
 * Snapshot of live subagent activity for the currently-active
 * conversation, driven by the host-side AgentTaskStore. The trace reads the
 * tasks for its agent rows: which one waits on the user, which failed,
 * which still runs after its call returned (#796).
 */
export type AgentsStatusInfo = {
  running: number
  waiting: number
  error: number
  total: number
  tasks: AgentsTaskInfo[]
}

/**
 * Per-prompt manifest of what context the host attached to a user turn.
 * Built by the host in `src/workspace-context/manifest.ts`, rendered by the
 * `ContextManifest` component in the user-message bubble. Persisted on
 * `ChatMessage.context` so historical turns can still surface what they
 * actually sent. Phases 3+ append more items (collectors, semantic hits);
 * the shape stays stable.
 */
export type PromptContextManifest = {
  version: 1
  workspace?: WorkspaceInfo
  opencode?: {
    directory?: string
    configMode: "isolated" | "user"
    /**
     * Best-effort list of tool families opencode is *expected* to expose for
     * this turn (populated in Phase 5). Concrete tool calls are classified
     * after the fact via the wire-format pass.
     */
    toolFamilies?: string[]
  }
  totals: {
    includedItems: number
    skippedItems: number
    truncatedItems: number
    includedBytes: number
    /** Phase 4+ budget; 0 means "no budget enforced yet". */
    budgetBytes: number
  }
  items: PromptContextManifestItem[]
}

export type PromptContextManifestItemSource =
  | "editor"
  | "mention"
  | "attachment"
  | "openTab"
  | "git"
  | "diagnostic"
  | "recentEdit"
  | "doc"
  | "symbol"
  | "semantic"
  | "opencode"
  | "omo"
  | "external"
  | "conversation"

export type PromptContextManifestItemKind =
  | "file"
  | "selection"
  | "snippet"
  | "diff"
  | "diagnostic"
  | "symbol"
  | "summary"
  | "indexResult"
  | "conversation"

export type PromptContextManifestItem = {
  id: string
  source: PromptContextManifestItemSource
  kind: PromptContextManifestItemKind
  label: string
  path?: string
  root?: string
  reason: string
  status: "included" | "skipped" | "truncated" | "available"
  bytes?: number
  budgetBytes?: number
  external?: boolean
  priority?: number
}

export type Attachment = {
  /** Stable id used to dedup / remove an attachment in the prompt UI. */
  id: string
  mime: string
  filename: string
  /**
   * `data:<mime>;base64,...` — used for `<img src>` previews. Optional: an
   * attachment rebuilt from a restored non-image block carries only its
   * `storageID`; the host resolves the bytes from the attachment store.
   */
  dataUrl?: string
  /** Bytes of the underlying file (for size display + cap enforcement). */
  bytes: number
  /**
   * Absolute filesystem path on the host. When present we forward `file://<sourcePath>`
   * to opencode so the LLM can read the file directly (works for files outside
   * the workspace too). Stays optional because restored attachments from older
   * conversations may not have it.
   */
  sourcePath?: string
  /** Reference into the host-side attachment store (see the block doc above). */
  storageID?: string
}

/** Messages sent from the extension host to the webview. */
/** What a sound tells of (#874): a request waiting for an answer, or how a turn ended. */
export type SoundName = "permission" | "question" | "done" | "failed"

export type Outbound =
  | { type: "ready"; connected: boolean; selection: Selection }
  | { type: "connected"; connected: boolean; error?: string }
  | { type: "selection"; selection: Selection }
  | { type: "modelCatalog"; catalog: ModelCatalogInfo }
  | { type: "contextUsage"; usage?: ContextUsage }
  | { type: "commands"; commands: CommandInfo[] }
  | { type: "conversations"; conversations: ConversationSummary[]; activeID?: string; external?: ExternalSessionSummary[] }
  | { type: "restore"; conversationID: string; messages: ChatMessage[]; reviewHunks?: Record<string, ReviewHunkState> }
  | { type: "context"; ref: EditorContextRef }
  | { type: "userMessage"; id: string; text: string; ref?: EditorContextRef; backendID?: string; attachments?: Attachment[]; mentions?: string[]; conversationMentions?: ConversationMention[]; context?: PromptContextManifest }
  | { type: "userMessageBackendID"; id: string; backendID: string }
  /**
   * Followup to `userMessage` after the host finishes reading mentions and
   * builds the full manifest. Sent as a separate event so the user message
   * bubble appears instantly (no waiting on file I/O) and the manifest pill
   * fills in once the host knows the included/truncated/skipped state.
   */
  | { type: "userMessageContext"; id: string; context: PromptContextManifest }
  | { type: "assistantStart"; id: string }
  | { type: "assistantSummary"; id: string }
  | { type: "textDelta"; id: string; delta: string }
  | { type: "reasoningDelta"; id: string; delta: string }
  | { type: "tool"; id: string; update: ToolUpdate; actor?: ReviewChangeActor }
  | { type: "patch"; id: string; files: string[]; diff?: string; actor?: ReviewChangeActor }
  | { type: "reviewHunkState"; key: string; state?: ReviewHunkState }
  /**
   * The files the host holds a before-copy for. `files` are the pending ones;
   * `tracked` names every one, pending or settled, so the card leaves those
   * paths to the host and does not also list them from tool results.
   * `undoWaits`: a turn is running, and the host refuses Undo of any row
   * until it ends (#814). `autoKeep`: changes are kept with no review (#872),
   * so the card lists nothing, what tool results say included.
   */
  | { type: "reviewFiles"; files: ReviewFile[]; tracked: string[]; undoWaits: boolean; autoKeep: boolean }
  | { type: "assistantError"; id: string; message: string }
  | { type: "assistantDone"; id: string; usage?: UsageDelta }
  /**
   * What a step that went on to run tools used. Its message is not done, so
   * `assistantDone` never carries it, and the provider bills it like any
   * other step (#827).
   */
  | { type: "assistantUsage"; id: string; usage: UsageDelta }
  | { type: "aborted" }
  | { type: "sessionBusy" }
  /** opencode is waiting to retry a failed provider call; no `retry` means it moved on (#611). */
  | { type: "sessionRetry"; retry?: SessionRetryInfo }
  | { type: "sessionIdle" }
  /**
   * Play these, one after another (#874). The host has checked that the user
   * asked for them; `volume` is 0 to 1. `test`: the user asked to hear them,
   * and the webview says so when it cannot play (`soundBlocked`).
   */
  | { type: "sound"; sounds: SoundName[]; volume: number; test?: boolean }
  /**
   * Whether the user has the sounds on (#890). While they are, the webview
   * starts its audio at the viewer's next click or key press, ahead of the
   * first sound: a page may start audio only within seconds of one.
   */
  | { type: "soundsEnabled"; enabled: boolean }
  /**
   * Sent when the host is deferring a `sessionIdle` because a continuation
   * is imminent (background subagents running, or a continuation toast
   * recently observed). The webview should treat this as "still busy but
   * waiting on the next turn" — keep busy true, surface a "Continuing…"
   * indicator. Cleared by a subsequent `sessionBusy` / `assistantStart`
   * (continuation took over) or `sessionIdle` (defer timed out).
   */
  | { type: "continuationPending"; pending: boolean }
  /**
   * `always` is what an "Allow always" answer would save as rules (#619).
   * `subagent` is set when a subagent asks, and absent for the main agent.
   */
  | { type: "permission"; id: string; title: string; pattern?: string | string[]; always?: string[]; subagent?: PermissionSubagent }
  /**
   * A permission was answered. Also fires for our own reply (opencode echoes
   * `permission.replied` back), which the webview has already acted on — the
   * point of the event is the answer that came from somewhere else.
   */
  | { type: "permissionResolved"; id: string }
  /** The full saved-rule list; sent on mount and after every change (#619). */
  | { type: "permissionRules"; rules: PermissionRuleInfo[] }
  | { type: "question"; id: string; questions: QuestionInfo[] }
  | { type: "questionResolved"; id: string }
  | { type: "messageRemoved"; id: string }
  // Host -> webview: replace the live composer's text (e.g. /undo restoring the
  // undone prompt, /redo clearing it). Applied to the bottom send composer only.
  /** `mentions` and `conversationMentions` are what the text's `@` tokens stand for, as a sent message holds them. */
  | { type: "setComposerText"; text: string; mention?: string; mentions?: string[]; conversationMentions?: ConversationMention[] }
  | { type: "appendComposerText"; text: string; mention?: string }
  | { type: "agentsStatus"; status: AgentsStatusInfo }
  | { type: "fileSearchResult"; requestID: number; hits: FileSearchHit[] }
  | { type: "listDirResult"; requestID: number; entries: DirEntry[] }
  | { type: "attachmentResult"; requestID: number; attachments: Attachment[]; error?: string }

/** Messages sent from the webview to the extension host. */
export type Inbound =
  | { type: "mounted" }
  | { type: "send"; text: string; mentions?: string[]; attachments?: Attachment[]; conversationMentions?: ConversationMention[] }
  | { type: "runCommand"; command: string; arguments: string }
  | { type: "editMessage"; id: string; text: string; mentions?: string[]; attachments?: Attachment[]; conversationMentions?: ConversationMention[] }
  | { type: "abort" }
  | { type: "createConversation" }
  | { type: "openConversation"; id: string }
  /** Adopt an opencode session (from the TUI/web) into a saved conversation and open it. */
  | { type: "importSession"; sessionID: string }
  /** Re-fetch the server's session list (history popover opening). */
  | { type: "refreshSessions"; search?: string }
  | { type: "renameConversation"; id: string; title: string }
  | { type: "deleteConversation"; id: string }
  /**
   * Delete an opencode session that has no saved conversation here (an
   * unopened row in the history list). The host deletes it on the server and
   * drops it from the list (#660).
   */
  | { type: "deleteSession"; sessionID: string }
  /** Rename an unopened session on the server; its server title is the only one it has (#662). */
  | { type: "renameSession"; sessionID: string; title: string }
  | { type: "apply"; code: string; language?: string }
  /** `lines` selects whole lines, first and last, 1-based: a mention's `#L5-9`. */
  | { type: "openFile"; path: string; lines?: [number, number] }
  | { type: "openExternal"; url: string }
  | { type: "openReviewChange"; change: ReviewChange }
  | { type: "reviewAllInChange"; source: string; path: string; action: ReviewHunkState }
  /** Keep or Undo a file the host reviews against its before-copy. */
  | { type: "reviewFile"; path: string; action: ReviewHunkState }
  /**
   * Keep or Undo every file the host reviews, from the card's head. One
   * request, so the host can work through them in order and answer for all
   * of them at once (#822).
   */
  | { type: "reviewAllFiles"; action: ReviewHunkState }
  /**
   * The colours the theme gives added and deleted lines in the gutter, read
   * from the webview's theme variables: the host draws the review's gutter
   * marks in them and has no way to read a theme itself (#821).
   */
  | { type: "gutterColors"; added: string; removed: string }
  /** A test of the sounds could not play: nobody has clicked or typed in the panel yet (#874). */
  | { type: "soundBlocked" }
  /**
   * Direct agent selection from the picker's Agent chips. Undefined name
   * means "reset to the opencode default agent".
   */
  | { type: "setAgent"; name?: string }
  /**
   * Direct model/effort selection from the in-panel picker. All-undefined
   * means "reset to the opencode default model". The host validates
   * `variant` against the model's live variant list before persisting.
   */
  | { type: "setModel"; providerID?: string; modelID?: string; variant?: string }
  /** Re-fetch the provider list and re-push `modelCatalog` (picker opened). */
  | { type: "refreshModels" }
  /** Fold/unfold a provider group in the model picker (persisted host-side). */
  | { type: "setProviderCollapsed"; providerID: string; collapsed: boolean }
  | { type: "fileSearch"; requestID: number; query: string }
  | { type: "listDir"; requestID: number; path: string }
  | { type: "attachFile"; requestID: number }
  | { type: "permissionReply"; id: string; response: "once" | "always" | "reject" }
  | { type: "removePermissionRule"; id: string }
  | { type: "clearPermissionRules" }
  | { type: "questionReply"; id: string; answers: string[][] }
  | { type: "questionReject"; id: string }
