import * as vscode from "vscode"
import type { ServerManager, Backend } from "../server"
import type { Preferences } from "../preferences"
import {
  subscribeSession,
  type PermissionRequest,
  type QuestionRequest,
  type Subscription,
  type Toast,
  type ToolUpdate,
  createSessionStreamState,
  resumeStreamState,
  type SessionStreamState,
} from "./stream"
import { getEditorContext, formatContextHeader } from "../context"
import { searchWorkspaceFiles, listWorkspaceDir } from "../file-search"
import { pickAttachments, bytesToDataUrl } from "../attachments"
import { AttachmentStore, dataUrlToBytes } from "./attachment-store"
import { log } from "../output"
import { buildModelCatalog, isUserSelectableAgent, listModels, validVariant, type ModelInfo, type ProviderShape } from "../picker"
import { unlistedModelNote } from "./turn-error"
import { SOUNDS_ENABLED, Sounds, turnFailed } from "./sounds"
import type { AgentCatalogEntry } from "../protocol"
import type {
  Attachment,
  ChatBlock,
  ChatMessage,
  CommandInfo,
  ExternalSessionSummary,
  Inbound,
  Outbound,
  PermissionSubagent,
  ReviewHunkState,
} from "../protocol"
import { withBuiltinCommands } from "./builtin-commands"
import { BuiltinRunners } from "./builtin-runners"
import { readContextUsage } from "./context-usage"
import { adoptStorageIDs, migrateConversationsToWorkspace } from "./conversation-store"
import { MAX_EXTERNAL_SESSIONS, externalSessionSummaries, importedMessages, type ServerMessageItem, type SessionInfo } from "./import-session"
import { catchUp, endsMidTurn, serverIDOf } from "./catch-up"
import { ChatSelection, TRANSCRIPT_READ_LIMIT } from "./chat-selection"
import { PermissionRuleStore } from "./permission-rules"
import { ConversationManager } from "./conversation-manager"
import { ContinuationState, isContinuationToast } from "./continuation-state"
import { sweepAbortTree, drainAbortTree } from "./abort-tree"
import { SubagentDispatch } from "./subagent-dispatch"
import { relativeToCwd } from "./paths"
import { emptyTranscript, reduceTranscript, type Transcript } from "../../webview/src/transcript"
import { ReviewController } from "../review/controller"
import { TurnStarter } from "./turn-starter"
import type { RecentEditsTracker } from "../workspace-context/recent-edits"
import { AgentTaskStore, classifyTerminal, type AgentTask } from "../agents/task-store"
import { summarizeAgentTasks } from "../agents/summary"
import { SubagentTracker } from "../agents/subagent-tracker"
import { toWire } from "./wire-format"
import { applyCode, openFile } from "./fs-ops"

/**
 * What "Allow always" saves. Tools name the broader pattern in `always`
 * (`git *` for `git status`); older servers send none, so the literal
 * patterns are the fallback.
 */
function alwaysPatterns(perm: PermissionRequest): string[] {
  return perm.always.length > 0 ? perm.always : perm.patterns
}

export class ChatView implements vscode.WebviewViewProvider {
  static viewType = "opencui.chat"

  private view?: vscode.WebviewView
  private sessionID?: string
  private subscription?: Subscription
  private activePermissions = new Map<string, PermissionRequest>()
  /** The request last put on the webview's card; see `showWaitingPermission`. */
  private shownPermissionID?: string
  private permissionRules: PermissionRuleStore
  private permissionRulesUnsub?: vscode.Disposable
  /**
   * Raw top-level sessions from the last `session.list` fetch. Kept unfiltered
   * so binding a session locally (import, fork) removes it from the popover's
   * external section on the next post without a refetch.
   */
  private serverSessions: SessionInfo[] = []
  private activeQuestions = new Map<string, QuestionRequest>()
  private readonly activityEmitter = new vscode.EventEmitter<void>()
  /** Fires when the view becomes visible and when a prompt is sent; drives the binary drift check (#615). */
  readonly onDidUserActivity = this.activityEmitter.event
  /**
   * Last (text + variant) pair we surfaced as a toast plus its timestamp.
   * opencode can fire identical `tui.toast.show` events dozens of times
   * per second (e.g. "Used N tools" while Hephaestus iterates) — we
   * suppress repeats within `TOAST_DEDUP_MS` of the previous identical one.
   */
  private lastToast?: { key: string; at: number }
  private static readonly TOAST_DEDUP_MS = 3000
  /** What the server said went wrong with the running turn, kept for the turn's end. */
  private turnError?: string
  /** Background re-sweeps after a Stop, to catch late orchestrator dispatches. */
  private static readonly ABORT_DRAIN_PASSES = 6
  private static readonly ABORT_DRAIN_INTERVAL_MS = 1000
  /** Minimum gap between automatic SSE re-attach attempts after stream loss. */
  private static readonly STREAM_REATTACH_MIN_MS = 10_000
  /**
   * "This turn isn't done yet" defer for opencode/omo continuations.
   * Owns its own timer + signal gating; see {@link ContinuationState}
   * for the two-source defer logic.
   */
  private continuationState: ContinuationState
  /** opencode messageID → webview-side id used in UI */
  private messageMap = new Map<string, string>()
  /** Stream dedup/offset state, shared across re-attaches of the same session (#585). */
  private streamState?: SessionStreamState
  /**
   * Tails removed by `/undo`, newest last, so `/redo` can re-append them. Purely
   * in-memory: it does not survive a reload, and any new turn or conversation
   * switch clears it (the future has diverged). No server->ChatMessage converter
   * exists, so this buffer is how redo rebuilds the removed messages.
   */
  private redoStack: ChatMessage[][] = []
  private manager: ConversationManager
  /**
   * The open conversation as the webview holds it: `post` runs every message
   * through the reducer the webview runs, so what is saved is what the panel
   * shows (#864). Its `busy` and `aborting` are the webview's own; the
   * session's are `turnActive` and `aborting` below.
   */
  private transcript: Transcript = emptyTranscript
  private get messages(): ChatMessage[] {
    return this.transcript.messages
  }
  private set messages(messages: ChatMessage[]) {
    this.transcript = { ...this.transcript, messages }
  }
  private get reviewHunks(): Record<string, ReviewHunkState> {
    return this.transcript.reviewHunks
  }
  private set reviewHunks(reviewHunks: Record<string, ReviewHunkState>) {
    this.transcript = { ...this.transcript, reviewHunks }
  }
  /** Webview ID of the user message currently awaiting a backend ID from the stream. */
  private pendingUserBackendID?: string
  /** The review of what the agent changed: its before-copies, the editors, Keep and Undo. The editor's commands call it. */
  readonly review: ReviewController
  /** The sounds for a request and for a turn's end (#874). The command that tests them calls it. */
  readonly sounds = new Sounds({
    post: (msg) => this.post(msg),
    canPlay: () => this.view !== undefined,
    away: () => !vscode.window.state.focused || !this.view?.visible,
  })
  private contextUsageRequest = 0
  /** Names from the last `command.list` fetch — lets a custom command shadow a built-in. */
  private customCommandNames = new Set<string>()
  /**
   * Cached provider fetch backing the in-panel model picker. Refetched on
   * webview mount and on `refreshModels` (picker open); prefs changes only
   * re-post from this cache (recents / variant memory moved, models didn't).
   */
  private modelCatalogModels?: ModelInfo[]
  private modelCatalogAgents?: AgentCatalogEntry[]
  private modelCatalogFetch?: Promise<void>
  /**
   * True between user-pressed Stop and the subsequent `session.idle` event.
   * While true, drop incoming SSE message/tool deltas — opencode keeps draining
   * its in-flight LLM response for a moment after abort, and we don't want to
   * mutate the already-stopped message with leftover content.
   */
  private aborting = false
  /**
   * True while a turn is in flight from the webview's point of view: set when
   * a turn starts (send / builtin / SSE user-assistant-busy events), cleared
   * exactly where `sessionIdle` is posted (postIdle). A continuation defer
   * keeps it true — the webview is still busy and Stop must reach the abort
   * path. Guards `abortCurrent` against the Stop-races-turn-completion
   * deadlock (#579): aborting an already-idle session emits no new
   * session.idle, so entering the aborting state then would wedge both sides
   * forever.
   *
   * The review is told whenever this flips: Undo of a change waits for the
   * turn's end (#814).
   */
  private get turnActive(): boolean {
    return this.turnRunning
  }
  private set turnActive(active: boolean) {
    if (active === this.turnRunning) return
    this.turnRunning = active
    this.review.turnActiveChanged()
  }
  private turnRunning = false
  private taskStoreUnsub?: vscode.Disposable
  /** Bridges SSE tool events into the SubagentTracker. See {@link SubagentDispatch}. */
  private subagentDispatch: SubagentDispatch
  /**
   * Implementations of the backend-bound built-in slash commands
   * (`/compact`, `/init`, `/undo`, `/redo`, `/fork`). See {@link BuiltinRunners}.
   */
  private builtinRunners: BuiltinRunners
  /** What starts a turn: a prompt, a slash command, a sent prompt edited in place. */
  private turnStarter: TurnStarter
  /** Each conversation's own model, effort and agent. See {@link ChatSelection}. */
  private selection: ChatSelection
  /**
   * Single per-conversation subagent state machine. Reset on
   * `createConversation` / `selectConversation` / `dispose`. Constructed
   * lazily inside `attachSubscription` because the SSE subscription's
   * `addChildSession` / `removeChildSession` are the wiring it depends
   * on — both don't exist until we have a session to subscribe to.
   */
  private subagentTracker?: SubagentTracker
  /** Disk home for attachment bytes; conversation state keeps references only. */
  private attachmentStore: AttachmentStore

  constructor(
    private context: vscode.ExtensionContext,
    private servers: ServerManager,
    private prefs: Preferences,
    private recentEdits: RecentEditsTracker,
    private taskStore?: AgentTaskStore,
  ) {
    // Memento.update writes to the in-memory cache synchronously and only the
    // disk flush is async, so the very-next `workspaceState.get` below still
    // sees the migrated data. We `.catch` here so a disk-flush rejection is
    // logged (and the migration-done flag stays unset, retrying next launch).
    void migrateConversationsToWorkspace(context).catch((e) => log("migrateConversations failed", e))
    this.manager = new ConversationManager(context)
    this.permissionRules = new PermissionRuleStore(context.workspaceState)
    this.permissionRulesUnsub = this.permissionRules.onDidChange((rules) =>
      this.post({ type: "permissionRules", rules }),
    )
    this.attachmentStore = new AttachmentStore(context.storageUri ?? context.globalStorageUri)
    this.selection = new ChatSelection({
      prefs: this.prefs,
      manager: this.manager,
      getModels: () => this.modelCatalogModels,
      getAgents: () => this.modelCatalogAgents,
      hasMessages: () => this.messages.length > 0,
      readTranscript: async () => {
        const sessionID = this.sessionID
        if (!sessionID) return []
        // Only a server that already runs: entering a conversation starts none.
        const backend = this.servers.currentBackend()
        if (!backend) return undefined
        const res = await backend.api.session.messages(sessionID, { limit: TRANSCRIPT_READ_LIMIT })
        return res.error || !res.data ? undefined : (res.data as ServerMessageItem[])
      },
      post: () => {
        // Before the webview is up, `ready` carries the selection.
        if (this.webviewMounted) this.postSelection()
      },
    })
    context.subscriptions.push(
      this.prefs.onPick(() => this.selection.picked()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(SOUNDS_ENABLED)) this.sounds.announce()
      }),
    )
    this.review = new ReviewController({
      servers: this.servers,
      storage: context.storageUri ?? context.globalStorageUri,
      subscriptions: context.subscriptions,
      post: (msg) => this.post(msg),
      getMessages: () => this.messages,
      getReviewHunks: () => this.reviewHunks,
      getSessionID: () => this.sessionID,
      getActiveConversationID: () => this.manager.getActiveID(),
      isTurnActive: () => this.turnActive,
    })
    this.subagentDispatch = new SubagentDispatch({
      taskStore: this.taskStore,
      getSessionID: () => this.sessionID,
      getActiveConversationID: () => this.manager.getActiveID(),
      collapseToGraceIfSettled: () => this.continuationState.collapseToGraceIfSettled(),
    })
    this.continuationState = new ContinuationState({
      post: (msg) => this.post(msg),
      activeSubagentCount: () => this.subagentDispatch.activeSubagentCount(),
      emitIdle: () => this.settleSessionIdle(),
    })
    this.builtinRunners = new BuiltinRunners({
      prefs: this.prefs,
      manager: this.manager,
      getSessionID: () => this.sessionID,
      setSessionID: (id) => {
        this.sessionID = id
      },
      hasSubscription: () => this.subscription !== undefined,
      attachSubscription: (backend, sessionID) => this.attachSubscription(backend, sessionID),
      beginBuiltinTurn: (display) => this.turnStarter.beginBuiltinTurn(display),
      failTurn: (message) => this.turnStarter.failTurnUnstick(message, "Command failed"),
      post: (msg) => this.post(msg),
      getMessages: () => this.messages,
      setMessages: (messages) => {
        this.messages = messages
      },
      getRedoStack: () => this.redoStack,
      getReviewHunks: () => this.reviewHunks,
      clearReviewHunks: () => {
        this.reviewHunks = {}
      },
      reviewBeforeUndo: (tail) => this.review.beforeUndo(tail),
      filesReverted: (returned) => void this.review.filesReverted(returned),
      forkReview: (conversationID) => this.review.fork(conversationID),
      saveActive: () => this.saveActive(),
      sendConversationState: () => this.sendConversationState(),
      resetSessionState: () => this.resetSessionState(),
      applyActiveSnapshot: () => this.applyActiveSnapshot(),
      refreshContextUsage: (backend) => this.refreshContextUsage(backend),
    })
    this.turnStarter = new TurnStarter({
      servers: this.servers,
      prefs: this.prefs,
      manager: this.manager,
      recentEdits: this.recentEdits,
      review: this.review,
      subagentDispatch: this.subagentDispatch,
      builtinRunners: this.builtinRunners,
      post: (msg) => this.post(msg),
      getSessionID: () => this.sessionID,
      setSessionID: (id) => {
        this.sessionID = id
      },
      getSubscription: () => this.subscription,
      attachSubscription: (backend, sessionID) => this.attachSubscription(backend, sessionID),
      getMessages: () => this.messages,
      setMessages: (messages) => {
        this.messages = messages
      },
      clearReviewHunks: () => {
        this.reviewHunks = {}
      },
      saveActive: () => this.saveActive(),
      sendConversationState: () => this.sendConversationState(),
      postConversationsList: () => this.postConversationsList(),
      markTurnActive: () => {
        this.turnActive = true
        this.selection.remember()
      },
      clearRedoStack: () => {
        this.redoStack = []
      },
      setPendingUserBackendID: (userMessageID) => {
        this.pendingUserBackendID = userMessageID
      },
      supersedeAbortDrain: () => {
        this.abortGen++
      },
      postIdle: () => this.postIdle(),
      surfaceToast: (toast) => this.surfaceToast(toast),
      stashAttachments: (messageID, attachments) => this.stashAttachments(messageID, attachments),
      attachmentPartUrl: (a) => this.attachmentPartUrl(a),
      isCustomCommand: (name) => this.customCommandNames.has(name),
      newSession: () => this.newSession(),
    })
    this.applyActiveSnapshot()
    void this.manager.persist()
    if (this.taskStore) {
      this.taskStoreUnsub = this.taskStore.onDidChange((tasks) => this.postAgentsStatus(tasks))
    }
  }

  /**
   * The full end-of-turn settlement: drop the turn's open requests, tell the
   * webview, persist. Shared by the direct `session.idle` path and
   * ContinuationState's deferred-idle timers.
   */
  private settleSessionIdle() {
    // A pending permission/question cannot outlive its turn — opencode
    // blocks the turn on it. An entry surviving here would come back as a
    // card in the NEXT turn (showWaitingPermission reads these maps).
    this.activePermissions.clear()
    this.activeQuestions.clear()
    this.syncAttention()
    // Ahead of the idle: the webview sends a queued prompt the moment it
    // hears of the idle, and a turn followed by one is not done (#874).
    if (this.turnActive) this.sounds.play(this.turnError !== undefined || turnFailed(this.messages.at(-1)) ? "failed" : "done")
    this.postIdle()
    void this.manager.flushPersist()
  }

  /**
   * A turn the server refused outright (a model or an agent it does not
   * know) has no reply to carry the error, and a notification alone left the
   * prompt with nothing under it (#831). The error goes where the reply
   * would be: on the turn's last reply, which a 1.x server closes with the
   * same error only after the turn's idle, or on one made for it. A reply a
   * 2.x server has already closed with its error is left as it is.
   */
  private showTurnError() {
    const said = this.turnError
    this.turnError = undefined
    if (!said) return
    const last = this.messages.at(-1)
    const reply = last?.role === "assistant" ? last : undefined
    if (reply?.error) return
    const id = reply?.id ?? `a_error_${crypto.randomUUID()}`
    if (!reply) this.post({ type: "assistantStart", id })
    this.post({ type: "assistantError", id, message: unlistedModelNote(said, this.prefs.get(), this.modelCatalogModels) ?? said })
  }

  /**
   * The ONLY way to tell the webview the session is idle. Clearing
   * `turnActive` and posting `sessionIdle` must never diverge — a post
   * without the clear re-opens the #579 late-Stop deadlock.
   */
  private postIdle() {
    this.turnActive = false
    this.showTurnError()
    this.post({ type: "sessionIdle" })
    this.review.turnEnded()
  }

  private postAgentsStatus(tasks: AgentTask[]) {
    const activeID = this.manager.getActiveID()
    const status = summarizeAgentTasks(tasks, activeID)
    log(
      `[agents-status] post snapshot conv=${activeID} total=${status.total} (running=${status.running} waiting=${status.waiting} error=${status.error}) ids=[${status.tasks.map((t) => t.id).join(", ")}]`,
    )
    this.post({ type: "agentsStatus", status })
  }

  /**
   * Recompute "who is blocked on the user?" from the pending permission +
   * question maps and mirror it onto the task rows. Must be called after
   * every mutation of either map: a subagent's row reads `waiting` while
   * its request is open.
   *
   * The row that waits is the asker's (#786). The main agent has no row,
   * and neither has a subagent's own subagent, so their requests mark none.
   */
  private syncAgentWaitState() {
    const askers = [
      ...[...this.activePermissions.values()].map((perm) => perm.childSessionID),
      ...[...this.activeQuestions.values()].map((question) => question.sessionID),
    ]
    const waitingChildren = new Set<string>()
    for (const session of askers) {
      if (session && this.taskStore?.getByChildSession(session)) waitingChildren.add(session)
    }
    void this.subagentDispatch.setSubagentsWaiting(waitingChildren)
    this.syncAttention()
  }

  /**
   * A permission/question raised while the panel is hidden blocks the turn
   * with nothing on screen to answer it — opencode just waits. Mirror the
   * pending count onto the view container's badge so the activity bar shows
   * something is stuck on the user. Cleared the moment the view is visible
   * (the dialog itself is the affordance then) or the count drops to zero.
   */
  private syncAttention() {
    const view = this.view
    if (!view) return
    const pending = this.activePermissions.size + this.activeQuestions.size
    if (pending > 0 && !view.visible) {
      view.badge = {
        value: pending,
        tooltip: pending === 1 ? "1 request is waiting for your input" : `${pending} requests are waiting for your input`,
      }
      return
    }
    view.badge = undefined
    if (view.visible) this.attentionToastShown = false
  }

  /**
   * One toast per hidden stretch (reset when the view becomes visible), so a
   * permission storm doesn't stack notifications. The badge carries the count.
   */
  private attentionToastShown = false

  private maybeNotifyHidden(message: string) {
    const view = this.view
    if (!view || view.visible || this.attentionToastShown) return
    this.attentionToastShown = true
    void Promise.resolve(vscode.window.showInformationMessage(message, "Open Panel")).then((choice) => {
      if (choice === "Open Panel") this.focus()
    })
  }

  async resolveWebviewView(view: vscode.WebviewView) {
    log("ChatView.resolveWebviewView called")
    this.view = view
    try {
      await this.manager.load()
    } catch (e) {
      log("conversation load failed", e)
    }
    const failedLoads = this.manager.failedLoadTitles()
    if (failedLoads.length > 0) {
      const titles = failedLoads.map((title) => `"${title}"`).join(", ")
      log("conversation chunks failed to load", failedLoads)
      void vscode.window.showWarningMessage(
        `OpenCode Panel: couldn't load ${titles}. The saved transcript was left untouched, and new messages in that chat won't be saved.`,
      )
    }
    this.applyActiveSnapshot()
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.context.extensionUri, "dist"),
        vscode.Uri.joinPath(this.context.extensionUri, "media"),
      ],
    }
    try {
      view.webview.html = await this.buildHtml(view.webview)
      log("ChatView html set (length=" + view.webview.html.length + ")")
    } catch (e) {
      log("ChatView html build failed", e)
      const message = `Failed to build webview: ${(e as Error).message}`
      view.webview.html = `<!doctype html><html><body style="padding:20px;font-family:sans-serif;">
    <h2>OpenCode Panel</h2><p>${message}</p></body></html>`
    }
    view.webview.onDidReceiveMessage((msg: Inbound) => this.onMessage(msg))
    view.onDidDispose(() => this.dispose())
    view.onDidChangeVisibility(() => {
      this.syncAttention()
      if (view.visible) this.activityEmitter.fire()
    })

    vscode.window.onDidChangeActiveTextEditor(() => {
      this.pushContext()
      this.review.activeEditorChanged()
    }, null, this.context.subscriptions)
    this.review.viewOpened()
    vscode.window.onDidChangeTextEditorSelection(
      () => this.pushContext(),
      null,
      this.context.subscriptions,
    )
    this.prefs.onChange(() => {
      this.postSelection()
      // Recents and per-model variant memory ride on the catalog message —
      // re-post from cache so the picker reflects the pick it just made.
      this.postModelCatalog()
    })
  }

  focus() {
    this.view?.show?.(true)
  }

  async addSelectionToChat() {
    const ctx = getEditorContext()
    if (!this.view) {
      await vscode.commands.executeCommand("workbench.view.extension.opencui")
    }
    this.focus()
    const label = formatContextHeader(ctx)
    if (!label) return
    await this.whenMounted()
    this.post({ type: "appendComposerText", text: label + " ", mention: label.replace(/^@/, "") })
  }

  private webviewMounted = false
  private mountedWaiters: Array<() => void> = []

  private whenMounted(): Promise<void> {
    if (this.webviewMounted) return Promise.resolve()
    return new Promise((resolve) => {
      this.mountedWaiters.push(resolve)
    })
  }

  /**
   * Test-facing snapshot exposed through the extension's `activate()` exports.
   * `resolved` — VS Code called resolveWebviewView; `mounted` — the bundled
   * React app booted inside the webview and completed the `mounted` handshake.
   * The integration suite polls this to prove the real webview loads end to
   * end (CSP, bundle, protocol) — something no unit test can observe.
   */
  webviewState(): { resolved: boolean; mounted: boolean } {
    return { resolved: this.view !== undefined, mounted: this.webviewMounted }
  }

  async newSession() {
    await this.createConversation()
  }

  async createConversation() {
    this.resetSessionState()
    // Reuse an existing untouched "New conversation" (active or anywhere in
    // the list) so New-chat clicks switch to that empty chat instead of
    // piling up duplicates.
    const { conversation } = this.manager.addOrReuseEmpty("New conversation")
    this.manager.setActiveID(conversation.id)
    this.messages = []
    this.reviewHunks = {}
    this.selection.enter()
    await this.manager.flushPersist()
    this.sendConversationState()
    this.post({ type: "contextUsage", usage: undefined })
    if (this.taskStore) this.postAgentsStatus(this.taskStore.list())
  }

  async pickConversation() {
    const activeID = this.manager.getActiveID()
    const picked = await vscode.window.showQuickPick(
      [
        { label: "$(plus) New conversation", description: "Start a saved conversation", create: true },
        ...this.manager.summaries().map((c) => ({
          label: c.title,
          description: c.id === activeID ? "current" : new Date(c.updatedAt).toLocaleString(),
          id: c.id,
        })),
      ],
      { title: "Select OpenCode Panel conversation" },
    )
    if (!picked) return
    if ("create" in picked) {
      await this.createConversation()
      return
    }
    if ("id" in picked && typeof picked.id === "string") await this.selectConversation(picked.id)
  }

  private dispose() {
    this.resetSessionTracking()
    this.subscription?.abort()
    this.subscription = undefined
    this.aborting = false
    this.turnActive = false
    this.clearPendingDeltas()
    this.review.viewClosed()
    if (this.catalogRefreshTimer) {
      clearTimeout(this.catalogRefreshTimer)
      this.catalogRefreshTimer = undefined
    }
    this.taskStoreUnsub?.dispose()
    this.taskStoreUnsub = undefined
    this.activityEmitter.dispose()
    this.permissionRulesUnsub?.dispose()
    this.permissionRulesUnsub = undefined
    this.permissionRules.dispose()
    // Write any debounced tail before the view (and its context) goes away,
    // then stop accepting further debounced writes so a late timer can't fire
    // after teardown.
    void this.manager.flushPersist()
    this.manager.dispose()
  }

  /**
   * Flush any debounced conversation write to disk. Awaited from the
   * extension's `deactivate()` so a graceful shutdown mid-stream loses
   * nothing beyond the in-flight token.
   */
  async flushPersist(): Promise<void> {
    const review = this.review.flush()
    await Promise.all([this.manager.flushPersist(), review])
  }

  private post(msg: Outbound) {
    // Any non-delta message flushes buffered deltas first so nothing (tool
    // closures, sessionIdle, aborted…) can overtake text that arrived
    // before it. flushDeltas() itself posts delta-typed messages, so this
    // guard is also the recursion stop.
    if (msg.type !== "textDelta" && msg.type !== "reasoningDelta") this.flushDeltas()
    this.applyLocal(msg)
    this.view?.webview.postMessage(msg)
  }

  /**
   * Host-side token coalescing: streamed text/reasoning deltas buffer here
   * for up to DELTA_FLUSH_MS and go out as one post per run of same-kind
   * deltas to one message, in arrival order. Every delta used to cost its
   * own webview IPC message plus an applyLocal pass (message-array rebuild +
   * conversation snapshot); at fast token rates that work now happens
   * ~40×/s instead of per token. The webview's own per-frame coalescer sits
   * downstream, unchanged.
   *
   * An ordered run list, not a (kind, message) map: the map merged a
   * reasoning/text/reasoning interleave into one reasoning post ahead of
   * the text, and both block builders append by kind, so the second
   * thinking block landed before the answer it followed (#595).
   */
  private pendingDeltas: { type: "textDelta" | "reasoningDelta"; id: string; delta: string }[] = []
  private deltaFlushTimer?: ReturnType<typeof setTimeout>
  private static readonly DELTA_FLUSH_MS = 25

  private queueDelta(type: "textDelta" | "reasoningDelta", id: string, delta: string) {
    const last = this.pendingDeltas[this.pendingDeltas.length - 1]
    if (last && last.type === type && last.id === id) last.delta += delta
    else this.pendingDeltas.push({ type, id, delta })
    this.deltaFlushTimer ??= setTimeout(() => this.flushDeltas(), ChatView.DELTA_FLUSH_MS)
  }

  private flushDeltas() {
    if (this.deltaFlushTimer) {
      clearTimeout(this.deltaFlushTimer)
      this.deltaFlushTimer = undefined
    }
    if (!this.pendingDeltas.length) return
    const batch = this.pendingDeltas
    this.pendingDeltas = []
    for (const d of batch) this.post({ type: d.type, id: d.id, delta: d.delta })
  }

  /** Drop (not flush) buffered deltas — for teardown paths where posting
   *  them would leak stream content into a switched/disposed view. */
  private clearPendingDeltas() {
    if (this.deltaFlushTimer) {
      clearTimeout(this.deltaFlushTimer)
      this.deltaFlushTimer = undefined
    }
    this.pendingDeltas = []
  }

  private sendConversationState() {
    this.post({
      type: "conversations",
      conversations: this.manager.summaries(),
      activeID: this.manager.getActiveID(),
      external: this.externalSummaries(),
    })
    this.post({
      type: "restore",
      conversationID: this.manager.getActiveID(),
      messages: this.messages,
      reviewHunks: this.reviewHunks,
    })
  }

  private postConversationsList() {
    this.post({
      type: "conversations",
      conversations: this.manager.summaries(),
      activeID: this.manager.getActiveID(),
      external: this.externalSummaries(),
    })
  }

  private externalSummaries(): ExternalSessionSummary[] {
    return externalSessionSummaries(this.serverSessions, this.manager.boundSessionIDs())
  }

  /**
   * Sessions on the opencode server for this project that the panel doesn't
   * know about — created by the TUI, the web UI, or another client. The panel
   * is the only surface that can't see them: its conversations live in
   * workspaceState, not on the server, so without this fetch the asymmetry
   * reads as lost data to anyone running the TUI alongside.
   */
  /** Answers a permission through the v2 route. "always" never reaches the server; see #619. */
  private async replyPermission(requestID: string, reply: "once" | "reject") {
    try {
      const backend = await this.servers.ensure()
      const res = await backend.api.permission.reply(requestID, reply)
      if (res.error) log("permission reply failed", res.error)
    } catch (e) {
      log("permission reply failed", e)
    }
  }

  /**
   * After a rule is saved, answer the other asks still waiting that it now
   * covers, mirroring the batch approval the server did for its own list.
   */
  /**
   * The webview holds one card, and a later request replaces an earlier one
   * on it. Once the request on the card is settled, the oldest one still
   * open takes its place: left as it was, that one never showed again and
   * its tool call waited forever, which parallel subagents make likely
   * (#780). A request a saved rule covers is about to be answered and gets
   * no card.
   */
  private showWaitingPermission() {
    if (this.shownPermissionID && this.activePermissions.has(this.shownPermissionID)) return
    const next = [...this.activePermissions.values()].find((perm) => !this.permissionRules.allows(perm.permission, perm.patterns))
    this.shownPermissionID = next?.id
    if (next) this.postPermission(next)
  }

  private postPermission(perm: PermissionRequest) {
    this.post({
      type: "permission",
      id: perm.id,
      title: perm.title,
      pattern: perm.pattern,
      always: alwaysPatterns(perm),
      subagent: this.askingSubagent(perm),
    })
  }

  /**
   * With several agents at work, what to answer can depend on who asks, so a
   * subagent's request names it from the task that launched it (#784). A
   * session with no such task (a subagent's own subagent) is still marked,
   * with nothing known about it.
   */
  private askingSubagent(perm: PermissionRequest): PermissionSubagent | undefined {
    if (!perm.childSessionID) return undefined
    const task = this.taskStore?.getByChildSession(perm.childSessionID)
    return { agent: task?.subagent, task: task?.title }
  }

  private async answerCoveredPermissions() {
    for (const [id, perm] of [...this.activePermissions]) {
      if (!this.permissionRules.allows(perm.permission, perm.patterns)) continue
      this.activePermissions.delete(id)
      this.post({ type: "permissionResolved", id })
      await this.replyPermission(id, "once")
    }
    this.syncAgentWaitState()
  }

  private async refreshExternalSessions(backend?: Backend, search?: string) {
    try {
      const activeBackend = backend ?? (await this.servers.ensure())
      // roots, limit, and search filter on the server (#617).
      const res = await activeBackend.api.session.list({
        roots: true,
        limit: MAX_EXTERNAL_SESSIONS,
        search: search || undefined,
      })
      if (res.error || !res.data) {
        log("session list failed", res.error)
        return
      }
      this.serverSessions = res.data as SessionInfo[]
      this.postConversationsList()
    } catch (e) {
      log("session list threw", e)
    }
  }

  /**
   * Adopt a server session into a saved conversation and open it. Mirrors the
   * `/fork` adoption flow, but the transcript is rebuilt from the server's
   * message list instead of copied from local state.
   */
  private async importSession(sessionID: string) {
    // Double-click / stale-popover race: if something already bound this
    // session (an earlier import, a fork), open that conversation instead of
    // minting a duplicate.
    const existing = this.manager.findBySessionID(sessionID)
    if (existing) {
      await this.selectConversation(existing)
      return
    }
    try {
      const backend = await this.servers.ensure()
      const res = await backend.api.session.messages(sessionID)
      if (res.error || !res.data) {
        log("import session: messages fetch failed", res.error)
        void vscode.window.showErrorMessage("Failed to load the opencode session.")
        return
      }
      const messages = importedMessages(res.data as Parameters<typeof importedMessages>[0], backend.directory)
      const title =
        this.serverSessions.find((sess) => sess.id === sessionID)?.title?.trim() || "Imported session"

      this.resetSessionState()
      const conversation = this.manager.add(title.slice(0, 80))
      this.manager.setActiveID(conversation.id)
      this.manager.updateActive((c) => ({ ...c, sessionID, messages }))
      this.applyActiveSnapshot()
      await this.manager.flushPersist()
      this.sendConversationState()
      this.post({ type: "contextUsage", usage: undefined })
      void this.refreshContextUsage(backend)
      void this.reconcileOnConversationEntry(false)
    } catch (e) {
      log("import session threw", e)
      void vscode.window.showErrorMessage("Failed to load the opencode session.")
    }
  }

  /**
   * Hydrate live ChatView fields from the manager's persisted snapshot
   * of the active conversation.
   */
  private applyActiveSnapshot() {
    const snapshot = this.manager.loadActiveSnapshot()
    this.sessionID = snapshot.sessionID
    this.messages = snapshot.messages
    this.reviewHunks = snapshot.reviewHunks
    this.selection.enter()
  }

  /**
   * Tear down the live session state — used by createConversation /
   * selectConversation / deleteConversation when switching off the
   * current conversation. The manager's data stays intact; this only
   * resets the subscription + in-flight per-turn state.
   */
  private resetSessionState() {
    this.turnError = undefined
    this.contextUsageRequest++
    this.resetSessionTracking()
    this.subscription?.abort()
    this.subscription = undefined
    this.aborting = false
    this.turnActive = false
    this.review.sessionLeft()
    this.sessionID = undefined
    this.clearPendingDeltas()
    this.messageMap.clear()
    this.streamState = undefined
    this.redoStack = []
    this.activePermissions.clear()
    this.activeQuestions.clear()
    this.syncAttention()
  }

  private async selectConversation(id: string) {
    if (id === this.manager.getActiveID()) return
    this.resetSessionState()
    this.manager.setActiveID(id)
    // Read off the saved record: the copy loaded for the view below reads
    // every reply as settled, and the next save puts it in the record's place.
    const leftMidTurn = endsMidTurn(this.manager.active().messages)
    this.applyActiveSnapshot()
    await this.inflateActiveAttachments()
    await this.manager.flushPersist()
    this.sendConversationState()
    this.post({ type: "contextUsage", usage: undefined })
    if (this.sessionID) void this.refreshContextUsage()
    if (this.taskStore) this.postAgentsStatus(this.taskStore.list())
    void this.reconcileOnConversationEntry(leftMidTurn)
  }

  /**
   * Re-sync with an already-running backend when the user lands on a
   * conversation without sending anything (#884):
   * - a session still busy on the server (the chat was left mid-turn and the
   *   turn went on) gets its stream back, its transcript caught up, and its
   *   busy state, so the reply goes on where it is instead of looking frozen;
   * - a chat left mid-turn whose turn has ended since is caught up once;
   * - any other chat only has its stale task rows settled.
   * Only consults an already-running backend, never cold-starts one.
   */
  private async reconcileOnConversationEntry(leftMidTurn: boolean): Promise<void> {
    if (!this.sessionID) return
    const backend = this.servers.currentBackend()
    if (!backend) return
    const sessionID = this.sessionID
    const here = () => this.sessionID === sessionID
    const isBusy = await this.sessionIsBusy(backend, sessionID)
    if (!here()) return

    if (isBusy) {
      // Listen before reading: what the server writes after the transcript
      // is read then arrives on the stream, and nothing falls between.
      this.keepReplyIDs()
      if (!this.subscription) {
        try {
          await this.attachSubscription(backend, sessionID)
        } catch (e) {
          log("[reconcile] attachSubscription failed on conversation entry", e)
          return
        }
      }
      if (!here()) return
    }

    if (isBusy || leftMidTurn) {
      await this.catchUpWithServer(backend, sessionID, isBusy)
      if (!here()) return
    }

    if (isBusy) {
      this.turnActive = true
      this.post({ type: "sessionBusy" })
      // The turn can end before the stream is open, and nothing says so
      // afterwards: ask once more, and end it here if it is over.
      const stillBusy = await this.sessionIsBusy(backend, sessionID)
      if (here() && !stillBusy && this.turnActive) this.postIdle()
      return
    }

    if (!this.taskStore) return
    const tracker = new SubagentTracker({
      store: this.taskStore,
      getActiveConversationID: () => this.manager.getActiveID(),
      getParentSessionID: () => sessionID,
      subscription: { addChildSession: () => {}, removeChildSession: () => {} },
    })
    void tracker.reconcile(backend, sessionID)
  }

  private async sessionIsBusy(backend: Backend, sessionID: string): Promise<boolean> {
    try {
      const status = (await backend.api.session.status()).data?.[sessionID]
      return Boolean(status && status.type !== "idle")
    } catch (e) {
      log("[reconcile] session.status failed on conversation entry", e)
      return false
    }
  }

  /**
   * A reply keeps the id it has in the transcript when the stream names it
   * again. One that came with an imported session goes by the server's id,
   * and the stream would otherwise open a second reply beside it.
   */
  private keepReplyIDs() {
    for (const m of this.messages) {
      const id = m.role === "assistant" ? serverIDOf(m) : undefined
      if (id) this.messageMap.set(id, m.id)
    }
  }

  /**
   * Brings the open transcript up to what the server lists for a turn that
   * went on out of sight. With the turn still `running`, the stream opened
   * for it goes on from what is listed.
   */
  private async catchUpWithServer(backend: Backend, sessionID: string, running: boolean): Promise<void> {
    try {
      const res = await backend.api.session.messages(sessionID)
      if (this.sessionID !== sessionID || res.error || !res.data?.length) return
      const caught = catchUp(this.messages, res.data as ServerMessageItem[], backend.directory, running)
      if (caught.changed) {
        this.manager.updateActive((c) => ({ ...c, messages: caught.messages }))
        this.applyActiveSnapshot()
        await this.manager.flushPersist()
        if (this.sessionID !== sessionID) return
      }
      // A snapshot reads every reply as settled; the one the stream goes on
      // writing is live, and is drawn as such until it ends.
      const replyGoesOn = running && this.messages.at(-1)?.role === "assistant"
      if (replyGoesOn) this.messages = this.messages.map((m, i, all) => (i === all.length - 1 ? { ...m, pending: true } : m))
      if (caught.changed || replyGoesOn) {
        this.sendConversationState()
        void this.refreshContextUsage()
      }
      if (running && this.streamState?.sessionID === sessionID) {
        resumeStreamState(this.streamState, caught.resumed)
        this.keepReplyIDs()
      }
    } catch (e) {
      log("[reconcile] session.messages failed on conversation entry", e)
    }
  }

  private async renameConversation(id: string, title: string) {
    this.manager.rename(id, title)
    await this.manager.flushPersist()
    this.postConversationsList()
    // Best-effort: the panel keeps its own title, so a server miss costs
    // nothing here, but the TUI should show the same name when it can.
    const sessionID = this.manager.sessionIDOf(id)
    if (sessionID) void this.updateServerSessionTitle(sessionID, title)
  }

  /**
   * Rename an unopened server session from the history list (#662). Unlike a
   * saved conversation there is no local title to fall back on, so a server
   * failure is reported and nothing changes.
   */
  private async renameSession(sessionID: string, title: string) {
    // Stale-popover race: something bound it since the list was fetched.
    const existing = this.manager.findBySessionID(sessionID)
    if (existing) {
      await this.renameConversation(existing, title)
      return
    }
    if (await this.updateServerSessionTitle(sessionID, title)) {
      this.postConversationsList()
    } else {
      void vscode.window.showErrorMessage("Could not rename the chat in opencode. The name is unchanged.")
    }
  }

  private async updateServerSessionTitle(sessionID: string, title: string): Promise<boolean> {
    try {
      const backend = await this.servers.ensure()
      const res = await backend.api.session.update(sessionID, { title })
      if (res.error) {
        log("session.update failed", res.status, res.error)
        return false
      }
    } catch (e) {
      log("session.update threw", e)
      return false
    }
    this.serverSessions = this.serverSessions.map((s) => (s.id === sessionID ? { ...s, title } : s))
    return true
  }

  /**
   * Delete a saved conversation and, when it is bound to a session, that
   * session on the server first (#660). The history list is one set of
   * sessions split only by whether the panel holds a record, so a local-only
   * delete would bring the chat back as an unopened row on the next refresh.
   * Server first: a failure there leaves the record in place, so the list
   * never disagrees with the server.
   */
  private async deleteConversation(id: string) {
    const sessionID = this.manager.sessionIDOf(id)
    if (sessionID && (await this.deleteServerSession(sessionID)) === "failed") return
    const wasActive = this.manager.getActiveID() === id
    const removedStorageIDs = this.manager.storageIDs(id)
    this.manager.remove(id)
    this.review.conversationDeleted(id)
    // Drop the deleted conversation's task history so the popover
    // doesn't carry forward rows the user can no longer trace back to
    // anything. Best-effort; failures here aren't fatal.
    if (this.taskStore) {
      void this.taskStore.clearForConversation(id)
    }
    // GC attachment bytes nothing references anymore. Best-effort: a file
    // that survives a failed delete is orphaned disk, not broken state.
    if (removedStorageIDs.length) {
      const remaining = this.manager.allStorageIDs()
      for (const storageID of removedStorageIDs) {
        if (!remaining.has(storageID)) void this.attachmentStore.delete(storageID)
      }
    }
    if (wasActive) {
      this.resetSessionState()
      this.manager.setActiveID(this.manager.summaries()[0]!.id)
      const leftMidTurn = endsMidTurn(this.manager.active().messages)
      this.applyActiveSnapshot()
      await this.inflateActiveAttachments()
      await this.manager.flushPersist()
      this.sendConversationState()
      this.post({ type: "contextUsage", usage: undefined })
      if (this.sessionID) void this.refreshContextUsage()
      void this.reconcileOnConversationEntry(leftMidTurn)
      return
    }
    await this.manager.flushPersist()
    this.postConversationsList()
  }

  /**
   * Delete a session on the opencode server. "missing" counts as done: the
   * goal is that the session is gone, and this is also how a conversation
   * whose session was deleted from the TUI or another window gets cleaned
   * up. "failed" has already told the user and changed nothing.
   */
  private async deleteServerSession(sessionID: string): Promise<"deleted" | "missing" | "failed"> {
    let outcome: "deleted" | "missing" | "failed"
    try {
      const backend = await this.servers.ensure()
      const res = await backend.api.session.delete(sessionID)
      if (res.error) {
        log("session.delete failed", res.status, res.error)
        outcome = res.status === 404 ? "missing" : "failed"
      } else {
        outcome = "deleted"
      }
    } catch (e) {
      log("session.delete threw", e)
      outcome = "failed"
    }
    if (outcome === "failed") {
      void vscode.window.showErrorMessage("Could not delete the chat from opencode. Nothing was removed.")
      return outcome
    }
    // Prune the cached list too, or the session would show as an unopened
    // row until the next fetch.
    this.serverSessions = this.serverSessions.filter((s) => s.id !== sessionID)
    return outcome
  }

  /** Delete an unopened server session from the history list (#660). */
  private async deleteSession(sessionID: string) {
    // Stale-popover race: something bound it since the list was fetched.
    const existing = this.manager.findBySessionID(sessionID)
    if (existing) {
      await this.deleteConversation(existing)
      return
    }
    if ((await this.deleteServerSession(sessionID)) !== "failed") this.postConversationsList()
  }

  private saveActive() {
    this.manager.saveActiveSnapshot({
      sessionID: this.sessionID,
      messages: this.messages,
      reviewHunks: this.reviewHunks,
    })
    this.manager.schedulePersist()
  }

  /**
   * One-shot per mount: move legacy inline-base64 attachments into the
   * attachment store (so `persist()` can strip them) and re-inflate image
   * previews for storage-backed blocks. Runs before the restore post so the
   * webview's first paint has its thumbnails. Idempotent — after the first
   * migration there are no legacy blocks left, and inflation skips blocks
   * that already carry a dataUrl.
   */
  private async prepareStoredAttachments() {
    try {
      const migrated = await this.manager.migrateAttachments((bytes) => this.attachmentStore.save(bytes))
      if (migrated) {
        const active = this.manager.getMessages(this.manager.getActiveID()) ?? []
        this.messages = adoptStorageIDs(this.messages, active)
        this.saveActive()
      }
      await this.inflateActiveAttachments()
    } catch (e) {
      log("attachment migration/inflation failed", e)
    }
  }

  /**
   * Storage-backed image blocks persist without their base64 copy; the
   * webview's `<img>` previews need it back after a restore. Non-images
   * render as filename chips and never need bytes, so only image/* blocks
   * are read. Missing/empty files leave the block as-is (the thumbnail
   * falls back to a file icon).
   */
  private async inflateActiveAttachments() {
    const needsInflate = (b: ChatBlock) =>
      b.type === "attachment" && Boolean(b.storageID) && !b.dataUrl && b.mime.startsWith("image/")
    let changed = false
    const messages = await Promise.all(
      this.messages.map(async (m) => {
        if (!m.blocks.some(needsInflate)) return m
        const blocks = await Promise.all(
          m.blocks.map(async (b) => {
            if (!needsInflate(b) || b.type !== "attachment") return b
            const bytes = await this.attachmentStore.read(b.storageID!)
            if (!bytes || bytes.byteLength === 0) return b
            changed = true
            return { ...b, dataUrl: bytesToDataUrl(b.mime, bytes) }
          }),
        )
        return { ...m, blocks }
      }),
    )
    if (changed) this.messages = messages
  }

  /**
   * Write new attachment bytes into the attachment store and patch the
   * just-posted user message's blocks with the resulting storageIDs so the
   * persist layer can strip the inline base64. Attachments already carrying
   * a storageID (edit/retry resends) are reused without rewriting; a failed
   * save falls back to legacy inline persistence for that attachment.
   */
  private async stashAttachments(
    messageID: string,
    attachments?: Attachment[],
  ): Promise<Attachment[] | undefined> {
    if (!attachments?.length) return attachments
    const stored = await Promise.all(
      attachments.map(async (a) => {
        if (a.storageID || !a.dataUrl) return a
        const bytes = dataUrlToBytes(a.dataUrl)
        if (!bytes) return a
        const storageID = await this.attachmentStore.save(bytes)
        return storageID ? { ...a, storageID } : a
      }),
    )
    if (stored.some((a, i) => a !== attachments[i])) {
      this.messages = this.messages.map((m) => {
        if (m.id !== messageID) return m
        // The reducer built the attachment blocks in `attachments` order
        // (before the text block), so a running index maps block -> source.
        let idx = 0
        return {
          ...m,
          blocks: m.blocks.map((b) =>
            b.type === "attachment" ? { ...b, storageID: stored[idx++]?.storageID ?? b.storageID } : b,
          ),
        }
      })
      this.saveActive()
    }
    return stored
  }

  /**
   * Resolve the URL opencode receives for an attachment file part:
   * the original on-disk file when we still know it, else our stored copy,
   * else the inline data URL (legacy conversations only).
   */
  private attachmentPartUrl(a: Attachment): string | undefined {
    if (a.sourcePath) return vscode.Uri.file(a.sourcePath).toString()
    if (a.storageID) {
      const uri = this.attachmentStore.uriFor(a.storageID)
      if (uri) return uri.toString()
    }
    return a.dataUrl
  }

  private applyLocal(msg: Outbound) {
    const { messages, reviewHunks } = this.transcript
    this.transcript = reduceTranscript(this.transcript, msg)
    // Saving stamps the conversation's date, which is when it last ran
    // (#760), so a message that changed nothing must not save. A `restore`
    // is one: it shows the webview what is held here.
    if (this.messages !== messages || this.reviewHunks !== reviewHunks) this.saveActive()
    this.review.posted(msg)
  }

  private postSelection() {
    this.post({ type: "selection", selection: this.selection.wire() })
  }

  private postModelCatalog() {
    if (!this.modelCatalogModels) return
    const catalog = buildModelCatalog(
      this.modelCatalogModels,
      this.prefs.recentModels(),
      (providerID, modelID) => this.prefs.variantFor(providerID, modelID),
      this.modelCatalogAgents ?? [],
      this.prefs.collapsedProviders(),
    )
    this.post({ type: "modelCatalog", catalog })
  }

  /**
   * Fetch the provider list and push the model catalog. The picker posts
   * `refreshModels` on every open, so concurrent calls coalesce onto one
   * in-flight fetch instead of stacking HTTP requests.
   */
  private refreshModelCatalog(backend?: Backend): Promise<void> {
    if (this.modelCatalogFetch) return this.modelCatalogFetch
    this.modelCatalogFetch = (async () => {
      try {
        const activeBackend = backend ?? (await this.servers.ensure())
        // Agents failing must not take the model list down with it (and vice
        // versa) — the picker degrades to whichever half arrived.
        const [res, agentsRes] = await Promise.all([
          activeBackend.api.config.providers(),
          activeBackend.api.app.agents().catch((e: unknown) => {
            log("model catalog: app.agents threw", e)
            return undefined
          }),
        ])
        if (agentsRes?.data && !agentsRes.error) {
          // The server reports agents in config-discovery order, which reads
          // as arbitrary in the chips — sort so the row is stable and scannable.
          this.modelCatalogAgents = agentsRes.data
            .filter(isUserSelectableAgent)
            .flatMap((a) => (a.name ? [{ name: a.name, description: a.description }] : []))
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
        } else if (agentsRes) {
          log("model catalog: app.agents failed", agentsRes.error)
        }
        if (res.error || !res.data) {
          log("model catalog: config.providers failed", res.error)
          if (this.modelCatalogModels) this.postModelCatalog()
          return
        }
        this.modelCatalogModels = listModels((res.data.providers ?? []) as unknown as ProviderShape[])
        this.postModelCatalog()
        this.askAgainForEmptyCatalog(activeBackend)
      } catch (e) {
        log("model catalog refresh failed", e)
      } finally {
        this.modelCatalogFetch = undefined
        // What the open conversation's choice names may have gone from the lists, or come back.
        this.selection.enter()
      }
    })()
    return this.modelCatalogFetch
  }

  private catalogRefreshTimer?: ReturnType<typeof setTimeout>
  private static readonly CATALOG_REFRESH_MS = 300
  private static readonly EMPTY_CATALOG_RETRY_MS = [500, 1500, 4000]
  private emptyCatalogTries = 0

  /**
   * opencode publishes `catalog.updated` once per catalog finalize, and a
   * reload can finalize more than once in a row (integration reload, then
   * catalog reload), so a burst is collapsed into one re-fetch (#613).
   */
  private scheduleCatalogRefresh(backend: Backend, wait = ChatView.CATALOG_REFRESH_MS) {
    if (this.catalogRefreshTimer) clearTimeout(this.catalogRefreshTimer)
    this.catalogRefreshTimer = setTimeout(() => {
      this.catalogRefreshTimer = undefined
      void this.refreshModelCatalog(backend)
      void this.refreshCommands(backend)
    }, wait)
  }

  /**
   * A server that has just started may list nothing yet: a 2.x server lists
   * no model at the first ask and all of them a third of a second later
   * (recorded from 2.6.7), and announces them only on a session's stream,
   * which a window that has not prompted yet does not listen to. Which model
   * and agent a conversation may run on is read from these lists (#887), so
   * an empty one is asked for again, a few times.
   */
  private askAgainForEmptyCatalog(backend: Backend) {
    if (this.modelCatalogModels?.length && this.modelCatalogAgents?.length) {
      this.emptyCatalogTries = 0
      return
    }
    const wait = ChatView.EMPTY_CATALOG_RETRY_MS[this.emptyCatalogTries]
    if (wait === undefined) return
    this.emptyCatalogTries++
    this.scheduleCatalogRefresh(backend, wait)
  }

  private pushContext() {
    const ctx = getEditorContext()
    const label = formatContextHeader(ctx)
    this.post({ type: "context", ref: { path: ctx.filePath, label } })
  }

  private async refreshContextUsage(backend?: Backend) {
    const sessionID = this.sessionID
    if (!sessionID) {
      this.post({ type: "contextUsage", usage: undefined })
      return
    }
    const request = ++this.contextUsageRequest
    const conversationID = this.manager.getActiveID()
    try {
      const activeBackend = backend ?? await this.servers.ensure()
      const usage = await readContextUsage(activeBackend, sessionID)
      if (request !== this.contextUsageRequest || this.sessionID !== sessionID) return
      // A turn that was edited or undone is gone from the server, and what it
      // cost with it; the conversation's record keeps that (#792).
      const spent = usage ? this.manager.trackSpend(conversationID, usage.cost ?? 0) : 0
      this.post({ type: "contextUsage", usage: usage && { ...usage, cost: spent > 0 ? spent : undefined } })
    } catch (e) {
      log("context usage refresh failed", e)
    }
  }

  /**
   * Fetch the workspace's opencode custom commands and push them to the webview
   * for the `/` picker. Workspace/directory-scoped (not per-session), so there
   * is no request-sequence guard — a redundant refresh just re-sends the same
   * list. `takesArguments` (template contains `$ARGUMENTS`) drives the picker's
   * smart run UX.
   */
  private async refreshCommands(backend?: Backend) {
    try {
      const activeBackend = backend ?? (await this.servers.ensure())
      const res = await activeBackend.api.command.list()
      if (res.error || !res.data) {
        log("command.list failed", res.error)
        return
      }
      const custom: CommandInfo[] = res.data.map((c) => ({
        name: c.name,
        description: c.description,
        agent: c.agent,
        // 2.0 lists commands without templates: unknown means wait for
        // arguments, since a command sent half-formed is the worse mistake.
        takesArguments: c.template === undefined || /\$ARGUMENTS\b/.test(c.template),
      }))
      this.customCommandNames = new Set(custom.map((c) => c.name))
      // Merge opencode's built-ins (/compact, /undo, …); a custom command of
      // the same name wins and is dispatched through session.command instead.
      this.post({ type: "commands", commands: withBuiltinCommands(custom) })
    } catch (e) {
      log("command.list refresh failed", e)
    }
  }

  private async onMessage(msg: Inbound) {
    switch (msg.type) {
      case "mounted": {
        this.webviewMounted = true
        for (const resolve of this.mountedWaiters) resolve()
        this.mountedWaiters = []
        this.post({
          type: "ready",
          connected: false,
          selection: this.selection.wire(),
        })
        await this.prepareStoredAttachments()
        this.sendConversationState()
        this.post({ type: "permissionRules", rules: this.permissionRules.list() })
        this.sounds.announce()
        this.pushContext()
        if (this.taskStore) this.postAgentsStatus(this.taskStore.list())
        try {
          const backend = await this.servers.ensure()
          this.post({ type: "connected", connected: true })
          void this.refreshCommands(backend)
          void this.refreshModelCatalog(backend)
          void this.refreshExternalSessions(backend)
          if (this.sessionID) void this.refreshContextUsage(backend)
        } catch (e) {
          this.post({ type: "connected", connected: false, error: (e as Error).message })
        }
        return
      }
      case "send":
        this.activityEmitter.fire()
        await this.turnStarter.handleSend(msg.text, msg.mentions, msg.attachments, msg.conversationMentions)
        return
      case "runCommand":
        await this.turnStarter.handleRunCommand(msg.command, msg.arguments)
        return
      case "editMessage":
        await this.turnStarter.handleEdit(msg.id, msg.text, msg.mentions, msg.attachments, msg.conversationMentions)
        return
      case "fileSearch":
        try {
          const hits = await searchWorkspaceFiles(msg.query)
          this.post({ type: "fileSearchResult", requestID: msg.requestID, hits })
        } catch (e) {
          log("fileSearch failed", e)
          this.post({ type: "fileSearchResult", requestID: msg.requestID, hits: [] })
        }
        return
      case "listDir":
        try {
          const entries = await listWorkspaceDir(msg.path)
          this.post({ type: "listDirResult", requestID: msg.requestID, entries })
        } catch (e) {
          log("listDir failed", e)
          this.post({ type: "listDirResult", requestID: msg.requestID, entries: [] })
        }
        return
      case "attachFile":
        try {
          const result = await pickAttachments()
          this.post({
            type: "attachmentResult",
            requestID: msg.requestID,
            attachments: result.attachments,
            error: result.error,
          })
        } catch (e) {
          log("attachFile failed", e)
          this.post({
            type: "attachmentResult",
            requestID: msg.requestID,
            attachments: [],
            error: (e as Error).message,
          })
        }
        return
      case "abort":
        await this.abortCurrent()
        return
      case "createConversation":
        await this.createConversation()
        return
      case "openConversation":
        await this.selectConversation(msg.id)
        return
      case "importSession":
        await this.importSession(msg.sessionID)
        return
      case "refreshSessions":
        void this.refreshExternalSessions(undefined, msg.search)
        return
      case "renameConversation":
        await this.renameConversation(msg.id, msg.title)
        return
      case "deleteConversation":
        await this.deleteConversation(msg.id)
        return
      case "deleteSession":
        await this.deleteSession(msg.sessionID)
        return
      case "renameSession":
        await this.renameSession(msg.sessionID, msg.title)
        return
      case "apply":
        await applyCode(msg.code, msg.language)
        return
      case "openFile":
        await this.openWorkspaceFile(msg.path, msg.lines)
        return
      case "openExternal":
        // The webview only ever sends regex-matched http(s) URLs, but this is
        // a trust boundary — re-check the scheme so no other kind of URI can
        // reach openExternal through a forged message.
        if (/^https?:\/\//i.test(msg.url)) {
          await vscode.env.openExternal(vscode.Uri.parse(msg.url))
        }
        return
      case "openReviewChange":
        void this.review.openChange(msg.change)
        return
      case "reviewAllInChange":
        await this.review.settleToolResults(msg.source, msg.path, msg.action)
        return
      case "reviewFile":
        await this.review.settleFile(msg.path, msg.action)
        return
      case "reviewAllFiles":
        await this.review.settleAllFiles(msg.action)
        return
      case "gutterColors":
        this.review.setGutterColors(msg)
        return
      case "soundBlocked":
        this.sounds.blocked()
        return
      case "setAgent":
        // prefs.onChange re-posts selection + catalog, which is the echo the
        // picker's optimistic chip waits on.
        await this.prefs.setAgent(msg.name || undefined)
        return
      case "setModel": {
        if (!msg.providerID || !msg.modelID) {
          await this.prefs.setModel(undefined, undefined, undefined)
          return
        }
        const model = this.modelCatalogModels?.find(
          (m) => m.providerID === msg.providerID && m.modelID === msg.modelID,
        )
        await this.prefs.setModel(msg.providerID, msg.modelID, validVariant(model, msg.variant))
        return
      }
      case "refreshModels":
        void this.refreshModelCatalog()
        return
      case "setProviderCollapsed":
        // No catalog re-push: the picker folds optimistically, and an echo
        // would reset its keyboard position mid-interaction.
        await this.prefs.setProviderCollapsed(msg.providerID, msg.collapsed)
        return
      case "permissionReply": {
        const perm = this.activePermissions.get(msg.id)
        this.activePermissions.delete(msg.id)
        this.syncAgentWaitState()
        if (!this.sessionID) return
        if (msg.response !== "always") {
          this.showWaitingPermission()
          await this.replyPermission(msg.id, msg.response)
          return
        }
        // The server's own always-list is in-memory, instance-wide, and has
        // no list or remove route (#619), so the panel keeps the rule and the
        // server only ever sees "once".
        if (perm?.permission) {
          try {
            await this.permissionRules.add(perm.permission, alwaysPatterns(perm))
          } catch (e) {
            log("permission rule save failed", e)
          }
        }
        await this.replyPermission(msg.id, "once")
        await this.answerCoveredPermissions()
        this.showWaitingPermission()
        return
      }
      case "removePermissionRule":
        try {
          await this.permissionRules.remove(msg.id)
        } catch (e) {
          log("permission rule remove failed", e)
        }
        return
      case "clearPermissionRules":
        try {
          await this.permissionRules.clear()
        } catch (e) {
          log("permission rules clear failed", e)
        }
        return
      case "questionReply": {
        this.activeQuestions.delete(msg.id)
        this.syncAgentWaitState()
        await this.replyQuestion(msg.id, msg.answers)
        return
      }
      case "questionReject": {
        this.activeQuestions.delete(msg.id)
        this.syncAgentWaitState()
        await this.rejectQuestion(msg.id)
        return
      }
    }
  }

  /**
   * The reply / reject routes apply `WorkspaceRoutingMiddleware`, which reads
   * an optional `directory` query parameter to pick the right workspace's
   * pending-questions map. Without it, opencode falls back to a different
   * workspace, fails to find the pending request, logs "reply for unknown
   * request", and the original `Question.ask` Effect stays blocked forever,
   * exactly the "stuck after submit" symptom. The adapter sends it with
   * every reply.
   */
  private async replyQuestion(requestID: string, answers: string[][]) {
    try {
      const backend = await this.servers.ensure()
      const res = await backend.api.question.reply(requestID, answers)
      if (res.error) log("question reply failed", res.error)
    } catch (e) {
      log("question reply threw", e)
    }
  }

  private async rejectQuestion(requestID: string) {
    try {
      const backend = await this.servers.ensure()
      const res = await backend.api.question.reject(requestID)
      if (res.error) log("question reject failed", res.error)
    } catch (e) {
      log("question reject threw", e)
    }
  }

  /**
   * Surface an opencode toast. Warnings and errors go to VS Code's native
   * notification slot so users actually see them. Info / success goes to the
   * output channel only — these are typically "MCP server connected" /
   * "added N tools" chatter and don't deserve a popup. Consecutive identical
   * toasts within TOAST_DEDUP_MS are dropped (opencode can fire bursts).
   */

  /**
   * Tear down the continuation state machine + the subagent tracker.
   * Used at conversation boundaries, dispose, and after a user-initiated
   * abort settles. Both pieces are session-scoped — they don't survive
   * a switch.
   */
  private resetSessionTracking() {
    this.continuationState.reset()
    this.subagentTracker?.reset()
  }

  private surfaceToast(toast: Toast) {
    if (isContinuationToast(toast)) {
      this.continuationState.markSignal(`toast:${toast.title ?? "(no title)"}`)
    }
    // Normalize the message before computing the dedup key so closely-related
    // toasts collapse into one:
    //   - Strip leading whitespace + symbols / punctuation. Some agents
    //     (OhMyOpenCode etc.) animate a spinner by sending the same toast
    //     every ~100ms with a different leading glyph (·, •, ●, ○, ◌, ◦, …).
    //   - Replace digit runs with "N". Countdown-style toasts like "Todo
    //     Continuation — Resuming in 2s… (4 tasks remaining)" change every
    //     second; without this they'd each be a distinct popup.
    //   - Collapse whitespace and lowercase for stable matching.
    const normalizedMessage = toast.message
      .replace(/^[\s\p{P}\p{S}]+/u, "")
      .replace(/\d+/g, "N")
      .replace(/\s+/g, " ")
      .toLowerCase()
      .trim()
    const key = `${toast.variant}|${toast.title ?? ""}|${normalizedMessage}`
    const now = Date.now()
    if (this.lastToast && this.lastToast.key === key && now - this.lastToast.at < ChatView.TOAST_DEDUP_MS) {
      return
    }
    this.lastToast = { key, at: now }
    const prefix = toast.title ? `OpenCode Panel: ${toast.title}` : "OpenCode Panel"
    const text = `${prefix} — ${toast.message}`
    log(`toast [${toast.variant}]`, text)
    switch (toast.variant) {
      case "error":
        void vscode.window.showErrorMessage(text)
        return
      case "warning":
        void vscode.window.showWarningMessage(text)
        return
      // info / success stay in the output channel only.
    }
  }

  private async abortCurrent() {
    if (!this.sessionID) return
    if (!this.turnActive) {
      // Late Stop: the click raced the turn's own completion — sessionIdle
      // was already posted, there is nothing to abort, and an already-idle
      // session emits no new session.idle to ever clear an aborting state.
      // The webview showed a clickable Stop, so it holds a stale busy
      // belief; settle it instead of wedging both sides (#579).
      this.postIdle()
      return
    }
    const sessionID = this.sessionID
    this.aborting = true
    // A stopped turn reads Stopped: the webview takes no new reply while a
    // Stop settles, so an error kept for the turn's end would be saved and
    // not shown.
    this.turnError = undefined
    this.pendingUserBackendID = undefined
    this.post({ type: "aborted" })
    // The webview reducer drops its permission/question dialogs on
    // `aborted`; mirror that here or a dead prompt comes back as a card
    // in the next turn.
    this.activePermissions.clear()
    this.activeQuestions.clear()
    this.syncAttention()

    // Tear down the tracker's local view of the subagent tree first.
    // Two reasons:
    //   1. The store mutation runs in-process and is fast; doing it
    //      first means the popover settles immediately instead of
    //      waiting on the network round-trip.
    //   2. With the store's strict terminal guard, marking tasks
    //      `cancelled` now makes the user's Stop sticky — a late
    //      child error event (rate-limit / token-expired races
    //      arriving after the abort propagation) can no longer flip
    //      a cancelled row to `error`.
    const gen = ++this.abortGen
    // Each Stop is a fresh generation: sessions aborted by a PREVIOUS Stop
    // must be re-abortable, or a second Stop in the same conversation skips
    // the root entirely and the server keeps generating.
    this.abortedTree.clear()
    let childSessionIDs: string[] = []
    if (this.subagentTracker) {
      childSessionIDs = await this.subagentTracker.cancelForSession(sessionID)
    } else if (this.taskStore) {
      await this.taskStore.cancelSessionTasks(sessionID)
    }

    try {
      const backend = await this.servers.ensure()
      // Abort the WHOLE session subtree, root first.
      //
      // opencode's `session.abort` only propagates to foreground children
      // (the parent is blocked on their tool call). Background subagents and
      // omo's orchestrator sessions (e.g. Sisyphus) run as independent
      // sessions the parent never awaits, so a parent-only abort leaves them
      // alive — and an alive orchestrator keeps dispatching NEW background
      // tasks seconds after Stop. We therefore walk opencode's authoritative
      // tree (`session.children`, recursive) and abort every descendant,
      // seeded with the tracker's known child IDs in case a just-spawned
      // child isn't in `session.children` yet.
      //
      // Root is aborted first: an earlier version aborted parent + children
      // in parallel and hit a race where a child's cancel result reached the
      // still-live parent and spun up a new turn. Settling the parent before
      // its children closes that race.
      const state = { aborted: this.abortedTree, isLive: () => gen === this.abortGen }
      await sweepAbortTree(backend.api, sessionID, childSessionIDs, state)
      // Bounded safety net from the original design: with traversal gated on
      // the aborted set, a pass after a complete sweep terminates at the root
      // and goes quiet. Stop is one volley — the drain must NOT re-hunt the
      // tree, or it kills sessions spawned after Stop (see sweepAbortTree).
      void drainAbortTree(backend.api, sessionID, state, {
        passes: ChatView.ABORT_DRAIN_PASSES,
        intervalMs: ChatView.ABORT_DRAIN_INTERVAL_MS,
      })
    } catch (e) {
      log("session.abort failed", e)
    }
    // Do NOT close SSE — opencode will emit the final events telling us the
    // assistant message ended (session.idle clears this.aborting).
  }

  /**
   * Session ids aborted in the current Stop generation, shared by the initial
   * sweep and the background drain so they don't re-abort the same node.
   * Cleared in `abortCurrent` when a new generation starts — a stale entry
   * would make the next Stop skip the session entirely.
   */
  private abortedTree = new Set<string>()
  /**
   * Monotonic token identifying the current Stop. Bumped on each
   * `abortCurrent` and on each new user turn (`handleSend`) so a background
   * drain loop from a previous Stop cannot abort sessions belonging to work
   * the user has since restarted.
   */
  private abortGen = 0

  /**
   * Open a file a trace row or a mention's pill names. A mention in an old
   * message may name a file that has moved since, so a failure is said: a
   * click that does nothing reads as a broken control (#841).
   */
  private async openWorkspaceFile(path: string, lines?: [number, number]) {
    // The webview is a trust boundary: only a range of real lines is a selection.
    const range = lines && lines.every((n) => Number.isInteger(n) && n >= 1) && lines[0] <= lines[1] ? lines : undefined
    try {
      await openFile(path, undefined, range)
    } catch {
      void vscode.window.showWarningMessage(`OpenCode Panel: could not open ${path}.`)
    }
  }

  private lastStreamReattachAt = 0

  /**
   * Best-effort re-subscribe after the SSE stream died. Throttled so a server
   * that crashes immediately on every boot can't drive a respawn loop —
   * outside the window the next user action re-attaches lazily instead.
   */
  private async reattachAfterStreamLoss() {
    if (!this.sessionID) return
    const now = Date.now()
    if (now - this.lastStreamReattachAt < ChatView.STREAM_REATTACH_MIN_MS) {
      log("[sse] re-attach throttled; will reconnect on next action")
      return
    }
    this.lastStreamReattachAt = now
    try {
      const backend = await this.servers.ensure()
      if (!this.sessionID || this.subscription) return
      await this.attachSubscription(backend, this.sessionID)
      log("[sse] re-attached after stream loss")
    } catch (e) {
      log("[sse] re-attach failed; will reconnect on next action", e)
    }
  }

  private async attachSubscription(backend: Backend, sessionID: string) {
    this.subscription?.abort()
    // A re-attach after stream loss must resume at the dead stream's offsets:
    // fresh state re-announces the in-flight message and re-emits the full
    // text of any part opencode re-delivers (#585).
    if (this.streamState?.sessionID !== sessionID) this.streamState = createSessionStreamState(sessionID)
    const subscription = subscribeSession(backend, sessionID, {
      onUserMessage: (mid) => {
        // A user message on the stream means a turn is running, whichever
        // client started it (this panel, the TUI on a shared session, a
        // reattach replay).
        this.turnActive = true
        const targetID = this.pendingUserBackendID
        if (!targetID) return
        const target = this.messages.find((m) => m.id === targetID)
        if (!target || target.backendID) return
        this.pendingUserBackendID = undefined
        this.post({ type: "userMessageBackendID", id: targetID, backendID: mid })
      },
      onTurnDiff: () => this.review.turnDiffAnnounced(),
      onAssistantStart: (mid) => {
        this.turnActive = true
        // A new assistant turn means any deferred idle is moot — clear it
        // so the timer doesn't accidentally fire mid-stream and clear busy.
        this.continuationState.finishPending()
        // A reply the transcript already holds keeps its id (`keepReplyIDs`).
        const webviewID = this.messageMap.get(mid) ?? "a_" + mid
        this.messageMap.set(mid, webviewID)
        this.post({ type: "assistantStart", id: webviewID })
      },
      onAssistantSummary: (mid) => {
        // Presentation-only flag; same ignore-while-aborting gate as the
        // other non-terminal events.
        if (this.aborting) return
        const webviewID = this.messageMap.get(mid) ?? this.ensureWebviewID(mid)
        this.post({ type: "assistantSummary", id: webviewID })
      },
      onAssistantEnd: (mid, payload) => {
        const webviewID = this.messageMap.get(mid)
        if (!webviewID) return
        // While aborting, opencode reports the assistant message's end with an
        // "Aborted"-style error. That's redundant with the Stopped badge we
        // already set on `aborted` — suppress to avoid showing both.
        if (payload.error && !this.aborting) {
          this.post({ type: "assistantError", id: webviewID, message: payload.error })
        }
        this.post({ type: "assistantDone", id: webviewID, usage: payload.usage })
        void this.refreshContextUsage(backend)
      },
      // Not held back while aborting: the step it speaks of has ended and
      // been billed, whatever becomes of the turn.
      onAssistantUsage: (mid, usage) => {
        const webviewID = this.messageMap.get(mid)
        if (webviewID) this.post({ type: "assistantUsage", id: webviewID, usage })
      },
      onTextDelta: (mid, delta) => {
        if (this.aborting) return
        const webviewID = this.messageMap.get(mid) ?? this.ensureWebviewID(mid)
        this.queueDelta("textDelta", webviewID, delta)
      },
      onReasoningDelta: (mid, delta) => {
        if (this.aborting) return
        const webviewID = this.messageMap.get(mid) ?? this.ensureWebviewID(mid)
        this.queueDelta("reasoningDelta", webviewID, delta)
      },
      onTool: (mid, update) => {
        // While aborting, drop in-flight churn but let TERMINAL closures
        // through: a tool that finished (or errored) before the abort
        // propagated must not persist as "running" forever. Only for
        // messages we already know — never mint a new bubble mid-abort.
        const terminal = update.status === "completed" || update.status === "error"
        if (this.aborting && (!terminal || !this.messageMap.has(mid))) return
        // Forward to the subagent tracker FIRST so the store is
        // up-to-date before any downstream consumer (continuation gate,
        // task snapshot) reads from it. `forwardToolForSubagentTracking`
        // is responsible for filtering to subagent-dispatch tools and for
        // re-keying the task once metadata surfaces the child sessionID.
        void this.subagentDispatch.forwardTool(update, mid)
        const webviewID = this.messageMap.get(mid) ?? this.ensureWebviewID(mid)
        const wire = toWire(update, backend.directory)
        this.post({ type: "tool", id: webviewID, update: wire })
      },
      onPatch: (mid, files, diff) => {
        // Patches describe disk mutations that ALREADY happened — dropping
        // them while aborting just hides real changes from the Review panel.
        if (this.aborting && !this.messageMap.has(mid)) return
        const webviewID = this.messageMap.get(mid) ?? this.ensureWebviewID(mid)
        this.post({
          type: "patch",
          id: webviewID,
          files: files.map((f) => relativeToCwd(backend.directory, f)),
          diff,
        })
      },
      onPermissionNeeded: (perm) => {
        // Same ignore-while-aborting gate as the other non-terminal events: a
        // permission raised mid-Stop targets a session being torn down, and
        // nothing will ever answer it, so no `permission.replied` is coming to
        // clear the dialog either.
        if (this.aborting) return
        // A saved "Allow always" rule answers before the dialog shows (#619).
        if (this.permissionRules.allows(perm.permission, perm.patterns)) {
          void this.replyPermission(perm.id, "once")
          return
        }
        const heard = this.activePermissions.has(perm.id)
        this.activePermissions.set(perm.id, perm)
        this.syncAgentWaitState()
        this.maybeNotifyHidden(`OpenCode Panel is waiting for permission: ${perm.title}`)
        this.shownPermissionID = perm.id
        this.postPermission(perm)
        if (!heard) this.sounds.play("permission")
      },
      onPermissionResolved: (id) => {
        // Fires for our own reply too, where `permissionReply` already did
        // this — both sides are id-keyed, so the echo is a no-op.
        this.activePermissions.delete(id)
        this.syncAgentWaitState()
        this.post({ type: "permissionResolved", id })
        this.showWaitingPermission()
      },
      onQuestionAsked: (q) => {
        if (this.aborting) return
        const heard = this.activeQuestions.has(q.id)
        this.activeQuestions.set(q.id, q)
        this.syncAgentWaitState()
        this.maybeNotifyHidden("OpenCode Panel is waiting for you to answer a question.")
        this.post({
          type: "question",
          id: q.id,
          questions: q.questions,
        })
        if (!heard) this.sounds.play("question")
      },
      onQuestionResolved: (id) => {
        this.activeQuestions.delete(id)
        this.syncAgentWaitState()
        this.post({ type: "questionResolved", id })
      },
      onMessageRemoved: (backendID) => {
        const webviewID = this.messageMap.get(backendID)
        if (!webviewID) return
        this.messageMap.delete(backendID)
        this.post({ type: "messageRemoved", id: webviewID })
        void this.refreshContextUsage(backend)
      },
      onToast: (toast) => this.surfaceToast(toast),
      onSessionError: (message) => {
        log("session error", message)
        // A parent session.error that isn't mirrored by an assistant-message
        // error (that case is handled in onAssistantEnd) would otherwise fail
        // silently, so surface it. A server-side abort ("Aborted") settles
        // quietly — mirroring the chat bubble's Stopped convention — instead
        // of flashing a red toast.
        const classified = classifyTerminal(message)
        if (classified.status === "error") {
          if (this.turnActive && !this.aborting) this.turnError ??= message || "The session reported an error."
          this.surfaceToast({
            variant: "error",
            title: "Session error",
            message: message || "The session reported an error.",
          })
        }
      },
      onSessionBusy: () => {
        this.turnActive = true
        // A new busy state means continuation (if any) took over — cancel
        // any pending idle so we don't accidentally clear busy later.
        this.continuationState.finishPending()
        this.post({ type: "sessionBusy" })
        // A turn that begins while a Stop is settling is the server's own:
        // opencode 2.3 reports a cancelled subagent to its parent and wakes
        // it (recorded from 2.3.2), so the model answered after the user had
        // stopped it. The sweep will not abort the root twice; this does.
        if (this.aborting) void backend.api.session.abort(sessionID)
      },
      onSessionRetry: (retry) => {
        if (this.aborting) return
        this.post({ type: "sessionRetry", retry })
      },
      onCatalogUpdated: () => this.scheduleCatalogRefresh(backend),
      onSessionIdle: () => {
        const wasAborting = this.aborting
        this.aborting = false
        if (wasAborting) {
          // User-initiated abort bypasses the continuation defer — Stop
          // means stop now. Clear all continuation tracking so any
          // in-flight task parts (whose terminal events the SSE may not
          // send post-abort) don't poison the next turn. `abortCurrent`
          // already ran `cancelForSession` proactively; this is the
          // catch-all that covers any dispatch that snuck in between
          // the snapshot there and the session.idle arriving here.
          this.resetSessionTracking()
          if (this.sessionID) {
            if (this.subagentTracker) {
              void this.subagentTracker.cancelForSession(this.sessionID)
            } else if (this.taskStore) {
              void this.taskStore.cancelSessionTasks(this.sessionID)
            }
          }
          this.postIdle()
          void this.manager.flushPersist()
          return
        }
        if (this.continuationState.hasGate()) {
          this.continuationState.beginDefer("sessionIdle")
          return
        }
        this.continuationState.finishPending()
        this.settleSessionIdle()
      },
      onChildSessionEvent: (event) => {
        if (this.aborting) return
        // Route tool / patch events through the review-card pipeline FIRST so
        // the subagent's file changes show up in the panel even if the tracker
        // then decides to settle the row. The tracker's handleChildSessionEvent
        // ignores tool/patch variants so this isn't double-handling.
        if (event.type === "tool" || event.type === "patch") {
          this.appendSubagentBlock(event, backend.directory)
        }
        if (!this.subagentTracker) return
        void this.subagentTracker.handleChildSessionEvent(event).then(() => {
          // After any child terminal event, if we were deferring an
          // idle waiting on subagents and the store is now empty,
          // arm the short grace timer.
          this.continuationState.collapseToGraceIfSettled()
        })
      },
      onSessionTitleUpdate: (title) => {
        this.manager.rename(this.manager.getActiveID(), title)
        this.manager.schedulePersist()
        this.postConversationsList()
      },
      onChildSessionDiscovered: (info) => {
        if (this.aborting) return
        // Register for SSE routing IMMEDIATELY so we don't miss the child's
        // first tool/patch events while we wait for the parent's task tool
        // metadata to surface the child sessionID. Cheap idempotent add.
        subscription.addChildSession(info.id)
        if (!this.subagentTracker) return
        void this.subagentTracker.registerChildSession(info)
      },
      onStreamClosed: (reason) => {
        // No further events will arrive on this subscription. Drop it so the
        // `!this.subscription` re-attach checks work again (a dead-but-truthy
        // subscription used to block reconnection forever), unstick the
        // composer, and try one throttled re-attach — `ensure()` respawns the
        // server if the process died.
        if (this.subscription !== subscription) return
        log(`[sse] stream closed (${reason}); scheduling re-attach`)
        this.subscription = undefined
        this.aborting = false
        this.continuationState.finishPending()
        this.postIdle()
        void this.reattachAfterStreamLoss()
      },
    }, { state: this.streamState })
    this.subscription = subscription
    if (this.taskStore) {
      this.subagentTracker = new SubagentTracker({
        store: this.taskStore,
        getActiveConversationID: () => this.manager.getActiveID(),
        getParentSessionID: () => this.sessionID,
        subscription: {
          addChildSession: (id) => subscription.addChildSession(id),
          removeChildSession: (id) => subscription.removeChildSession(id),
        },
      })
      this.subagentDispatch.setTracker(this.subagentTracker)
      // Reconcile any rows that survived a VS Code reload. Best-effort —
      // failures fall through and stale rows simply linger until the
      // user clears them.
      void this.subagentTracker.reconcile(backend, sessionID)
    }
    try {
      await subscription.ready
    } catch {
      // error already surfaced via handler
    }
    // Refresh the command list on every (re)connect — picks up newly-added
    // command files and survives an opencode server restart.
    void this.refreshCommands(backend)
  }

  private ensureWebviewID(opencodeID: string): string {
    const existing = this.messageMap.get(opencodeID)
    if (existing) return existing
    const webviewID = "a_" + opencodeID
    this.messageMap.set(opencodeID, webviewID)
    this.post({ type: "assistantStart", id: webviewID })
    return webviewID
  }

  /**
   * Route a subagent's tool/patch event into the chat record + Review Panel.
   *
   * The parent webview message is located by walking back from the child
   * session's task (stored under `subagent:child:<childSessionID>` in the
   * task store, which carries the dispatching parent assistant message ID).
   * If that lookup fails, fall back to the most-recent assistant message in
   * the conversation — the user still gets the change in the review card,
   * just attached one bubble higher than ideal.
   */
  private appendSubagentBlock(
    event:
      | { type: "tool"; sessionID: string; messageID: string; update: ToolUpdate }
      | { type: "patch"; sessionID: string; messageID: string; files: string[]; diff?: string },
    cwd: string,
  ): void {
    const actor = this.resolveSubagentActor(event.sessionID)
    const parentWebviewID = this.locateParentWebviewID(event.sessionID)
    if (!parentWebviewID) {
      log(`[review] dropping ${event.type} from child ${event.sessionID} — no parent message in view`)
      return
    }
    if (event.type === "tool") {
      const wire = toWire(event.update, cwd)
      this.post({ type: "tool", id: parentWebviewID, update: wire, actor })
      return
    }
    this.post({
      type: "patch",
      id: parentWebviewID,
      files: event.files.map((f) => relativeToCwd(cwd, f)),
      diff: event.diff,
      actor,
    })
  }

  private resolveSubagentActor(childSessionID: string) {
    const task = this.taskStore?.getByChildSession(childSessionID)
    return {
      kind: "subagent" as const,
      sessionID: childSessionID,
      subagent: task?.subagent,
      callID: task?.callID,
    }
  }

  /**
   * Look up which parent assistant message a child session belongs to. The
   * AgentTaskStore tracks the dispatching `messageID` per subagent task;
   * combined with `this.messageMap` (backend → webview ID) we land on the
   * right bubble. Fallback: the most-recent assistant message in the view.
   */
  private locateParentWebviewID(childSessionID: string): string | undefined {
    const task = this.taskStore?.getByChildSession(childSessionID)
    if (task?.messageID) {
      const mapped = this.messageMap.get(task.messageID)
      if (mapped) return mapped
    }
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const message = this.messages[i]!
      if (message.role === "assistant") return message.id
    }
    return undefined
  }

  private async buildHtml(webview: vscode.Webview): Promise<string> {
    const htmlUri = vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview", "index.html")
    const bytes = await vscode.workspace.fs.readFile(htmlUri)
    let html = Buffer.from(bytes).toString("utf8")
    const csp = [
      `default-src 'none'`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'unsafe-inline' 'unsafe-eval' ${webview.cspSource}`,
      `img-src ${webview.cspSource} https: data: blob:`,
      `font-src ${webview.cspSource} data:`,
      // cspSource lets the webview fetch the on-demand shiki grammars.
      `connect-src ${webview.cspSource} data: blob:`,
      `worker-src blob:`,
    ].join("; ")
    // Grammars are fetched lazily from dist/webview/grammars/ (grammar-loader
    // in the webview); the base URI only exists host-side, so inject it.
    const grammarsBase = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview", "grammars"),
    )
    html = html.replace(
      "<head>",
      `<head><meta http-equiv="Content-Security-Policy" content="${csp}">` +
        `<script>window.__opencuiGrammarsBase=${JSON.stringify(grammarsBase.toString())}</script>`,
    )
    return html
  }
}
