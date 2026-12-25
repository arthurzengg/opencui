import * as vscode from "vscode"
import type { ServerManager } from "../server"
import type { ChatMessage, Outbound, ReviewChange, ReviewHunkState } from "../protocol"
import { log } from "../output"
import { relativeToCwd } from "../chat/paths"
import { splitReviewDiff } from "../chat/diff"
import { reviewAllForPath } from "../chat/review-actions"
import { openFileDocument, revealDocument, reviewPathExists } from "../chat/fs-ops"
import { extractChanges, isTextReviewPathName, reviewKey, samePath, turnChanges } from "../../webview/src/review-extract"
import { AUTO_KEEP, autoKeep } from "./auto-keep"
import { ReviewBaselines, type ReviewEntry } from "./baselines"
import { BaselineFile } from "./baseline-file"
import { BeforeDocuments, reviewedFile } from "./before-documents"
import { DocumentChanges } from "./document-changes"
import type { EditorChange } from "./editor-changes"
import { EditorMarks, gutterColors } from "./editor-marks"
import { EditorNavigation, nothingToReview } from "./editor-navigation"
import { EditorRows } from "./editor-rows"
import { TypedChanges } from "./typed-changes"
import { workspaceFiles } from "./workspace-files"

/**
 * What the review needs from ChatView, as closures so the view's fields stay
 * private (the pattern of the built-in runners and the subagent dispatch).
 */
export type ReviewControllerDeps = {
  servers: ServerManager
  /** The folder the before-copies are kept in between windows. */
  storage: vscode.Uri
  /** The extension's own: what is registered here lives as long as it does. */
  subscriptions: vscode.Disposable[]
  post: (msg: Outbound) => void
  getMessages: () => ChatMessage[]
  getReviewHunks: () => Record<string, ReviewHunkState>
  getSessionID: () => string | undefined
  getActiveConversationID: () => string
  /** A turn is in flight where the panel follows it. */
  isTurnActive: () => boolean
}

const REVIEW_FILES_DEBOUNCE_MS = 60
const BASELINE_SAVE_DEBOUNCE_MS = 400
const TURN_DIFF_DEBOUNCE_MS = 150
const TURN_DIFF_ANNOUNCED_MS = 20
const TURN_DIFF_SETTLE_MS = 900
const TURN_CATCH_UP_POLL_MS = 2000
const REVIEW_SYNC_DEBOUNCE_MS = 100

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * The review of what the agent changed in the open conversation: the
 * before-copies and their file, the reads of the turn's diff that feed them,
 * what is drawn in the editors, and Keep / Undo from the card and from the
 * editor. The older review built from tool results lives here too; it still
 * lists the files a turn's diff leaves out.
 *
 * ChatView owns it and tells it what happened: a turn began or ended, a
 * conversation was shown or left, files were reverted.
 */
export class ReviewController {
  /** Files reviewed against the text they had before the agent touched them (#809). */
  private readonly baselines: ReviewBaselines
  private readonly baselineFile: BaselineFile
  /** The conversation whose before-copies `baselines` holds. */
  private baselineConversation?: string
  private baselineLoads = 0
  /**
   * The user message whose turn the review has not finished reading, by its
   * id in the panel: set when a turn starts, cleared by the read that follows
   * its end, and kept with the before-copies. A turn cut short for the panel,
   * by a window reload or by another chat being shown, is read again when
   * its conversation is next shown.
   */
  private unreadTurn?: string
  /** What the review held when `/undo` took a tail of the conversation back, for `/redo` to bring back with it. */
  private undoneReview = new WeakMap<ChatMessage[], ReviewEntry[]>()
  /** Tells the user's edits to a file under review from the writes that reach its document from the disk (#826). */
  private readonly typedChanges = new TypedChanges()
  /** The pending changes of `baselines`, drawn in the open editors (#811). */
  private editorMarks?: EditorMarks
  /** The Keep / Undo row above each of them (#814). */
  private editorRows?: EditorRows
  /** The count in the status bar, the editor title's buttons and the way from change to change (#816). */
  private editorNavigation?: EditorNavigation
  /** The before-copies as documents, for the diff editor (#816). */
  private beforeDocuments?: BeforeDocuments
  /**
   * The agent works on this conversation where the panel does not follow it:
   * the conversation was left while a turn ran, and shown again before the
   * turn ended. The review reads such a turn until it ends.
   */
  private turnOutOfSight = false
  /**
   * The turn auto keep was on for (#872), by its user message's id in the
   * panel. It is kept to its end whatever the setting says since: the
   * server's diff is of the whole turn, and read once the setting is off it
   * would bring back what was kept.
   */
  private keptTurn?: string

  constructor(private deps: ReviewControllerDeps) {
    this.baselineFile = new BaselineFile(deps.storage)
    this.baselines = new ReviewBaselines(workspaceFiles(), () => this.reviewChanged())
    deps.subscriptions.push(
      // Once, with the before-copies it feeds, and not with each webview: a
      // second listener would have every change settle the one before it.
      vscode.workspace.onDidChangeTextDocument((event) => this.documentChanged(event)),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(AUTO_KEEP)) this.autoKeepChanged()
      }),
    )
  }

  /** Changes are kept with no review (#872): the setting is on, or the last turn is one it was on for. */
  private get keeping(): boolean {
    return autoKeep() || (this.keptTurn !== undefined && this.keptTurn === this.lastUserMessageID())
  }

  /** What the review holds changed: the card, the editors and the open before-copies follow. */
  private reviewChanged() {
    // Kept with no review, nothing held may wait, however it came to be
    // held: stored with the conversation, brought back by `/redo`, or taken
    // from a read that was under way when the setting went on.
    if (this.keeping) this.baselines.keepAll()
    this.queueReviewFiles()
    this.redrawEditors()
    this.beforeDocuments?.refresh()
  }

  /** The setting was flipped. */
  private autoKeepChanged() {
    if (!autoKeep()) {
      this.postReviewFiles()
      return
    }
    // What waits is kept where it stands, no file written, and so is the
    // rest of a turn that is running.
    this.keptTurn = this.lastUserMessageID()
    this.stopTurnDiffReads()
    this.unreadTurn = undefined
    this.keepToolResults()
    this.reviewChanged()
    this.flushReviewFiles()
  }

  /** While the agent works, its writes are its own and Undo waits. */
  private get agentWorking(): boolean {
    return this.deps.isTurnActive() || this.turnOutOfSight
  }

  private agentWorkingChanged() {
    this.postReviewFiles()
    this.editorRows?.refresh()
  }

  /**
   * A turn began or ended where the panel follows it. Undo of a change waits
   * for the turn's end (#814), so the card and the editor rows are told.
   */
  turnActiveChanged() {
    // A turn the panel follows is no longer one it only knows of.
    if (this.deps.isTurnActive()) this.turnOutOfSight = false
    this.agentWorkingChanged()
  }

  /** The panel's view is there: the review is drawn in the editors. */
  viewOpened() {
    this.editorMarks?.dispose()
    this.editorRows?.dispose()
    this.editorNavigation?.dispose()
    this.beforeDocuments?.dispose()
    const pendingChanges = new DocumentChanges((uri) => this.baselines.pending(uri))
    this.editorMarks = new EditorMarks(pendingChanges)
    this.editorMarks.refresh()
    this.editorRows = new EditorRows(pendingChanges, () => this.agentWorking)
    this.beforeDocuments = new BeforeDocuments((uri) => this.baselines.beforeOf(uri))
    this.editorNavigation = new EditorNavigation(
      pendingChanges,
      { files: () => this.baselines.pendingEntries(), changeCount: () => this.baselines.changeCount(), undoWaits: () => this.agentWorking },
      this.beforeDocuments,
    )
  }

  /** The panel's view is gone: what is owed to the disk is written, and the editors are let go. */
  viewClosed() {
    if (this.reviewSyncTimer) {
      clearTimeout(this.reviewSyncTimer)
      this.reviewSyncTimer = undefined
    }
    for (const timer of [this.turnDiffTimer, this.turnDiffSettleTimer]) if (timer) clearTimeout(timer)
    this.turnDiffTimer = undefined
    this.turnDiffSettleTimer = undefined
    this.flushReviewFiles()
    this.saveBaselines()
    this.editorMarks?.dispose()
    this.editorMarks = undefined
    this.editorRows?.dispose()
    this.editorRows = undefined
    this.editorNavigation?.dispose()
    this.editorNavigation = undefined
    this.beforeDocuments?.dispose()
    this.beforeDocuments = undefined
  }

  /**
   * Writes the before-copies out, the ones taken in the last moments too: a
   * turn a shutdown cuts short is read again from them.
   */
  flush(): Promise<void> {
    this.flushReviewFiles()
    this.saveBaselines()
    return this.baselineSaving
  }

  /** A message went to the webview: what it changes for the review. */
  posted(msg: Outbound) {
    switch (msg.type) {
      case "restore":
        // A webview that has just come up takes the review to be on, and would
        // draw the card for what tool results list. Posted from here, this
        // goes out ahead of the `restore` itself.
        if (this.keeping) this.postReviewFiles()
        this.queueReviewHunkSync()
        void this.loadBaselines()
        return
      case "tool":
        // Only a completed tool can change the review set — extractChanges
        // skips every other status, so pending/running ticks would sync for
        // nothing.
        if (msg.update.status === "completed") this.queueReviewHunkSync()
        return
      case "patch":
        this.queueReviewHunkSync()
        // A step that changed files has ended: the turn's diff has them now.
        this.queueTurnDiff()
        return
      case "reviewHunkState":
        this.queueReviewHunkSync()
        return
    }
  }

  /** Another editor took the focus. */
  activeEditorChanged() {
    this.queueReviewHunkSync()
  }

  /** The theme's gutter colours, as the webview read them (#821). */
  setGutterColors(reported: { added?: unknown; removed?: unknown }) {
    const colors = gutterColors(reported)
    if (colors) this.editorMarks?.setGutterColors(colors)
  }

  /**
   * The open conversation's session is let go: another conversation is shown,
   * or a new one begun.
   */
  sessionLeft() {
    // A read still owed to the conversation being left stays owed: the turn
    // is marked unread, and read again when the conversation is shown.
    this.stopTurnDiffReads()
    if (this.turnOutOfSight) {
      this.turnOutOfSight = false
      this.agentWorkingChanged()
    }
  }

  /** A conversation was deleted: its before-copies go with it, including any still waiting to be written. */
  conversationDeleted(id: string) {
    if (this.baselineConversation === id) this.baselineConversation = undefined
    void this.baselineFile.save(id, { entries: [] })
  }

  /** The server is about to put files back: a read of the turn's diff still owed would take the revert for the agent's work. */
  beforeRevert() {
    this.stopTurnDiffReads()
  }

  /** `/undo` is about to take `tail` back: the review as it stands is kept with it, for `/redo`. */
  beforeUndo(tail: ChatMessage[]) {
    this.beforeRevert()
    this.undoneReview.set(tail, this.baselines.snapshot())
  }

  /** The server has rewritten files: a revert took turns back, or `/redo` brought `returned` back. */
  filesReverted(returned?: ChatMessage[]): Promise<void> {
    return returned ? this.baselines.restore(this.undoneReview.get(returned) ?? []) : this.baselines.resync()
  }

  /** Carries the files under review into a forked conversation. */
  fork(conversationID: string): Promise<void> {
    return this.baselineFile.save(conversationID, { entries: this.baselines.list() })
  }

  async openChange(change: ReviewChange) {
    if (!isTextReviewPathName(change.path)) {
      vscode.window.showWarningMessage(`OpenCode Panel: ${change.path} cannot be reviewed as text.`)
      return
    }
    // A file the agent deleted has nothing to open; its diff shows what went.
    const deleted = this.baselines.pendingEntries().find((entry) => entry.after === null && samePath(entry.path, change.path))
    if (deleted && this.beforeDocuments) {
      await this.beforeDocuments.open(deleted)
      return
    }
    try {
      const root = this.backendDirectory()
      const doc = await openFileDocument(change.path, root)
      // Skips the re-show when this file is already the active editor — common
      // when the user just clicked a different row and the editor already moved
      // there. `revealDocument` owns that guard; the Undo path needs the same
      // one, and having each side spell it out is how they drifted apart.
      await revealDocument(doc, { viewColumn: vscode.ViewColumn.One, preview: false })
      // Hunk-state reconciliation (purging missing-file hunks) is independent
      // of where the editor is pointed — queue it so the editor swap never
      // waits on fs.stat I/O.
      this.queueReviewHunkSync()
    } catch (e) {
      log(`could not open review file ${change.path}`, e)
      vscode.window.showWarningMessage(`OpenCode Panel: could not open ${change.path} as text.`)
    }
  }

  private async purgeMissingFileHunks(changes: ReviewChange[]): Promise<void> {
    const seen = new Set<string>()
    const root = this.backendDirectory()
    for (const change of changes) {
      if (seen.has(change.path)) continue
      seen.add(change.path)
      // Never purge created files — they were just written and may not yet be
      // visible to the VS Code file-system API, or the workspace may not cover
      // the path. Purging here would permanently hide the review card.
      if (change.kind === "created") continue
      // A `deleted` change is SUPPOSED to leave the file gone — don't purge it
      // either; that's the desired post-change state and the user might still
      // want to Undo (restoring it) or Keep (confirming the delete).
      if (change.kind === "deleted") continue
      if (await reviewPathExists(change.path, root)) continue
      let purged = 0
      for (const sibling of changes) {
        if (!samePath(sibling.path, change.path)) continue
        for (const hunk of splitReviewDiff(sibling.patch).hunks) {
          const key = reviewKey(sibling, hunk.id)
          if (this.deps.getReviewHunks()[key]) continue
          this.deps.post({ type: "reviewHunkState", key, state: "rejected" })
          purged += 1
        }
      }
      if (purged) log(`purged ${purged} review hunks for missing file ${change.path}`)
    }
  }

  /** Keep or Undo of what tool results say about one file, from its row in the card. */
  async settleToolResults(source: string, requestedPath: string, action: ReviewHunkState) {
    if (action === "rejected" && this.undoHeld()) return
    // The webview's review row is keyed on the AGGREGATED change (one row per
    // path), but the action must iterate the UN-aggregated per-tool records:
    // `aggregateChanges` keeps only the LAST contributing record's `patch`,
    // so acting on the aggregated patch alone would silently miss every
    // earlier tool call's hunks. We pass both into the pure helper — records
    // drive the fs ops, the aggregated row drives the UI state updates.
    const aggregatedAll = turnChanges(this.deps.getMessages())
    const aggregated = aggregatedAll.find((c) => samePath(c.path, requestedPath))
    if (!aggregated) {
      log("reviewAllInChange: no matching change", { source, path: requestedPath, available: aggregatedAll.map((c) => c.path) })
      return
    }
    const records = extractChanges(this.deps.getMessages()).filter((c) => samePath(c.path, requestedPath))
    if (!records.length) {
      log("reviewAllInChange: aggregated row has no underlying records", { source, path: requestedPath })
      return
    }
    const root = this.backendDirectory()
    const result = await reviewAllForPath(records, aggregated, action, {
      root,
      reviewedKeys: this.deps.getReviewHunks(),
    })
    for (const update of result.hunkUpdates) {
      this.deps.post({ type: "reviewHunkState", key: update.key, state: update.state })
    }
    if (result.conflicts > 0) {
      const count = `${result.conflicts} hunk${result.conflicts === 1 ? "" : "s"}`
      vscode.window.showWarningMessage(
        action === "accepted"
          ? `OpenCode Panel: couldn't confirm ${count} in ${requestedPath} — the file has changed since opencode's last edit. Unconfirmed hunks stay in the review list.`
          : `OpenCode Panel: couldn't undo ${count} in ${requestedPath} — the file has changed since the diff was produced.`,
      )
    }
    // No explicit sync here: applied > 0 guarantees at least one
    // reviewHunkState post above (the all-reviewed case returned early inside
    // reviewAllForPath), and each of those already queued the debounced sync.
    if (result.applied === 0) {
      log("reviewAllInChange: no hunks applied", { source, path: requestedPath, action, conflicts: result.conflicts })
    }
  }

  private backendDirectory(): string | undefined {
    return this.deps.servers.currentWorkspace()?.fsPath
  }

  /**
   * Undo waits for the turn to end (#814): the agent works from the files as
   * it wrote them, and a change taken back under it fails its next edit or is
   * written again. The card and the editor rows do not offer Undo meanwhile;
   * this turns away a click that got through.
   */
  private undoHeld(): boolean {
    if (!this.agentWorking) return false
    vscode.window.setStatusBarMessage("OpenCode Panel: Undo is available when opencode finishes.", 4000)
    return true
  }

  /** Keep or Undo of one change, from its row in the editor (#814). */
  async settleChange(uri: string, version: number, change: EditorChange, action: ReviewHunkState) {
    // A row answers for the text it was drawn on. One still on screen after
    // the text moved on may sit where another change is now.
    const document = vscode.workspace.textDocuments.find((doc) => doc.uri.toString() === uri)
    if (!document || document.version !== version) return
    if (action === "accepted") {
      await this.baselines.keepChange(uri, change)
      return
    }
    if (this.undoHeld()) return
    if ((await this.baselines.undoChange(uri, change)) !== "moved") return
    vscode.window.showWarningMessage(
      `OpenCode Panel: couldn't undo this change in ${vscode.workspace.asRelativePath(document.uri)} — the file has changed since the panel last read it.`,
    )
  }

  /** Next or previous change awaiting review, from the editor (#816). */
  async navigate(direction: 1 | -1) {
    if (this.editorNavigation) await this.editorNavigation.go(direction)
    else nothingToReview()
  }

  /**
   * The diff of a file under review against its before-copy (#816). A
   * change's row hands over the file and the change's line. An editor's title
   * menu hands over its file and, second, the editor it is in, which is no
   * line; there, and run by name, the diff opens where the cursor is.
   */
  async openDiff(target?: vscode.Uri | string, line?: unknown) {
    const editor = vscode.window.activeTextEditor
    const uri = typeof target === "string" ? target : this.editorFile(target)
    const entry = uri ? this.baselines.pending(uri) : undefined
    if (!entry) return
    const here = editor && editor.document.uri.toString() === uri ? editor.selection.active.line : undefined
    await this.beforeDocuments?.open(entry, typeof line === "number" ? line : here)
  }

  /** Keep or Undo of every change in a file, from its editor's title (#816). */
  async settleEditorFile(target: vscode.Uri | undefined, action: ReviewHunkState) {
    const uri = this.editorFile(target)
    const entry = uri ? this.baselines.pending(uri) : undefined
    if (entry) await this.settleFile(entry.path, action)
  }

  /** The file an editor command is about: the one handed over, else the active editor's, a diff's side standing for its file. */
  private editorFile(target: vscode.Uri | undefined): string | undefined {
    const uri = target ?? vscode.window.activeTextEditor?.document.uri
    return uri && reviewedFile(uri)
  }

  /** Keep or Undo of every change in a file, from its row in the card. */
  async settleFile(path: string, action: ReviewHunkState) {
    if (action === "accepted") {
      await this.baselines.keep(path)
      return
    }
    if (this.undoHeld()) return
    const edited = this.baselines.rows().some((row) => row.path === path && row.kind === "updated")
    const outcome = await this.baselines.undo(path)
    if (outcome === "moved") {
      vscode.window.showWarningMessage(
        `OpenCode Panel: couldn't undo the changes in ${path} — the file has changed since the panel last read it. It stays in the review list.`,
      )
      return
    }
    if (outcome !== "done" || !edited) return
    // Shown, as Undo has always done, so the revert is seen and can be taken
    // back from the editor.
    try {
      await revealDocument(await openFileDocument(path, this.backendDirectory()))
    } catch (e) {
      log(`review: could not show ${path} after undoing it`, e)
    }
  }

  /**
   * Keep or Undo of every file under review, from the card's head (#822).
   * The files are settled one after another and none is shown: a turn can
   * change hundreds. A file in no editor is not opened for it either. One
   * that cannot be undone does not stop the rest, and all of those are named
   * in one warning.
   */
  async settleAllFiles(action: ReviewHunkState) {
    if (action === "rejected" && this.undoHeld()) return
    const left: string[] = []
    for (const entry of this.baselines.pendingEntries()) {
      if (action === "accepted") {
        await this.baselines.keep(entry.path)
        continue
      }
      const outcome = await this.baselines.undo(entry.path, true).catch((e) => {
        log(`review: undoing ${entry.path} failed`, e)
        return "moved" as const
      })
      if (outcome === "moved") left.push(entry.path)
    }
    if (!left.length) return
    const more = left.length > 3 ? ` and ${left.length - 3} more` : ""
    vscode.window.showWarningMessage(
      `OpenCode Panel: couldn't undo the changes in ${left.slice(0, 3).join(", ")}${more}. They were left as they are, in the review list; a file that changed since the panel last read it is not written to.`,
    )
  }

  /** An open document changed, or turned unsaved, or was saved. */
  private documentChanged(event: vscode.TextDocumentChangeEvent) {
    const uri = event.document.uri.toString()
    if (!event.contentChanges.length) {
      if (event.document.isDirty) this.typedChanges.turnedUnsaved(uri)
      return
    }
    if (!this.baselines.tracks(uri)) return
    const text = event.document.getText()
    const changes = event.contentChanges.map((change) => ({ offset: change.rangeOffset, length: change.rangeLength, text: change.text }))
    // A document rewritten from disk stays saved; one edited in an editor
    // turns unsaved, which the editor says in an event of its own a moment
    // after it announces the change; and an undo back to the saved text is
    // saved too, yet names its reason (all seen in a real editor, see
    // review-files.test.ts). While the agent works a rewrite from disk is its
    // doing; at any other time it is a revert's, or the user's own from
    // outside the editor.
    const writer = this.agentWorking ? "agent" : "disk"
    this.typedChanges.changed(uri, event.reason !== undefined || event.document.isDirty, (typed) =>
      this.baselines.documentChanged(uri, text, changes, typed ? "typed" : writer),
    )
    // Who made the change may not be known yet; what is drawn on the document
    // follows its text all the same.
    this.redrawEditors()
  }

  /** The marks on the changes under review and the rows above them are worked out again. */
  private redrawEditors() {
    this.editorMarks?.refresh()
    this.editorRows?.refresh()
  }

  private reviewFilesTimer?: ReturnType<typeof setTimeout>

  /**
   * Tells the webview which files are under review and writes their
   * before-copies to disk. Debounced: typing in a file under review changes
   * its counts on every keystroke.
   */
  private queueReviewFiles() {
    this.reviewFilesTimer ??= setTimeout(() => this.flushReviewFiles(), REVIEW_FILES_DEBOUNCE_MS)
  }

  private flushReviewFiles() {
    if (!this.reviewFilesTimer) return
    clearTimeout(this.reviewFilesTimer)
    this.reviewFilesTimer = undefined
    this.postReviewFiles()
    // The before-copies are whole files; they go to disk once typing pauses.
    this.queueBaselineSave()
  }

  private postReviewFiles() {
    this.deps.post({ type: "reviewFiles", files: this.baselines.rows(), tracked: this.baselines.paths(), undoWaits: this.agentWorking, autoKeep: this.keeping })
    // Here, and not on every change to the review: the count costs what the
    // card's rows cost, and is worked out with them.
    this.editorNavigation?.refresh()
  }

  private baselineSaveTimer?: ReturnType<typeof setTimeout>
  /** The writes of before-copies so far, one after another so an older one cannot land last. */
  private baselineSaving: Promise<void> = Promise.resolve()

  private queueBaselineSave() {
    this.baselineSaveTimer ??= setTimeout(() => this.saveBaselines(), BASELINE_SAVE_DEBOUNCE_MS)
  }

  private saveBaselines() {
    if (!this.baselineSaveTimer) return
    clearTimeout(this.baselineSaveTimer)
    this.baselineSaveTimer = undefined
    const conversation = this.baselineConversation
    if (!conversation) return
    const review = { entries: this.baselines.list(), ...(this.unreadTurn ? { turn: this.unreadTurn } : {}) }
    this.baselineSaving = this.baselineSaving.then(() => this.baselineFile.save(conversation, review))
  }

  /** A turn begins with this user message: until its end has been read, the review owes it a read. */
  turnStarted(userMessageID: string) {
    const wasKeeping = this.keeping
    this.keptTurn = autoKeep() ? userMessageID : undefined
    this.baselines.startTurn()
    if (this.keptTurn) return
    if (wasKeeping) {
      // The review is back with this turn. A tool result of the last moments
      // may not be marked yet, and the card would list it.
      this.keepToolResults()
      this.postReviewFiles()
    }
    this.unreadTurn = userMessageID
    this.queueBaselineSave()
  }

  /** The turn ended: its diff is read now, and once more when the server has had its time. */
  turnEnded() {
    this.queueTurnDiff()
    // A 1.x server works out the last step's diff after it reports idle, and
    // says when it has. This read is for a server that does not say, and it
    // is the one after which the turn counts as read.
    if (this.turnDiffSettleTimer) clearTimeout(this.turnDiffSettleTimer)
    this.turnDiffSettleTimer = setTimeout(() => {
      this.turnDiffSettleTimer = undefined
      this.turnDiffClosing = this.unreadTurn
      this.queueTurnDiff()
    }, TURN_DIFF_SETTLE_MS)
  }

  /** The server says the running turn's diff has changed (#819): it is read at once. */
  turnDiffAnnounced() {
    this.queueTurnDiff(TURN_DIFF_ANNOUNCED_MS)
  }

  private lastUserMessageID(): string | undefined {
    return this.deps.getMessages().findLast((message) => message.role === "user")?.id
  }

  /** Brings the active conversation's before-copies in, after writing out the ones held. */
  private async loadBaselines() {
    const id = this.deps.getActiveConversationID()
    // The same conversation restored again (after /undo, or a webview that
    // came back): what is held is newer than what is on disk.
    if (id === this.baselineConversation) {
      this.queueReviewFiles()
      return
    }
    this.flushReviewFiles()
    this.saveBaselines()
    const load = ++this.baselineLoads
    const stored = id ? await this.baselineFile.load(id) : { entries: [] }
    if (load !== this.baselineLoads) return
    this.baselineConversation = id
    this.unreadTurn = !this.keeping && stored.turn !== undefined && stored.turn === this.lastUserMessageID() ? stored.turn : undefined
    this.baselines.load(stored.entries)
    if (this.unreadTurn) {
      void this.catchUpTurn(this.unreadTurn)
      return
    }
    // Between turns nothing but the user changes the files, and the review
    // was not looking while another conversation, or no window, was shown.
    await this.baselines.resync()
  }

  /**
   * Reads again a turn the review stopped following: the window was reloaded,
   * or another chat shown, while the agent worked. What the files hold beyond
   * the review's last look is then the agent's. The agent may be working
   * still, out of the panel's sight; the turn is read until it ends, and
   * Undo waits as it does during any turn.
   */
  private async catchUpTurn(turn: string) {
    const run = ++this.turnDiffEpoch
    const conversation = this.deps.getActiveConversationID()
    const owed = () => run === this.turnDiffEpoch && this.unreadTurn === turn && this.deps.getActiveConversationID() === conversation && !this.deps.isTurnActive()
    try {
      const backend = await this.deps.servers.ensure()
      let wasWorking = false
      while (owed()) {
        const sessionID = this.deps.getSessionID()
        const statuses = sessionID ? ((await backend.api.session.status()).data as Record<string, { type?: string } | undefined> | undefined) : undefined
        if (!owed()) return
        const status = sessionID ? statuses?.[sessionID] : undefined
        const working = status !== undefined && status.type !== "idle"
        if (working !== this.turnOutOfSight) {
          this.turnOutOfSight = working
          this.agentWorkingChanged()
        }
        // A 1.x server works out the last step's diff after it reports idle.
        if (wasWorking && !working) await delay(TURN_DIFF_SETTLE_MS)
        if (!owed()) return
        if (!working) this.turnDiffClosing = turn
        await this.readTurnDiff()
        if (!working) return
        wasWorking = true
        await delay(TURN_CATCH_UP_POLL_MS)
      }
    } catch (e) {
      log("review: reading an interrupted turn again failed", e)
      if (owed() && this.turnOutOfSight) {
        this.turnOutOfSight = false
        this.agentWorkingChanged()
      }
    }
  }

  /**
   * A file the before-copy review holds is listed from there, so what tool
   * results say about it is settled: once the review lets the file go, the
   * card must not list those results as pending again.
   */
  private settleTrackedToolResults() {
    const tracked = this.baselines.paths()
    if (!tracked.length) return
    // The files' own rows first: told only that the tool results are settled,
    // the card has no row for a file until the list of files arrives, and the
    // row is gone for a moment (#825).
    this.flushReviewFiles()
    this.keepToolResults((path) => tracked.some((held) => samePath(held, path)))
  }

  /** Marks what tool results say about the files `of` picks as kept, where it carries no mark yet. */
  private keepToolResults(of: (path: string) => boolean = () => true) {
    for (const change of turnChanges(this.deps.getMessages())) {
      if (!of(change.path)) continue
      for (const hunk of splitReviewDiff(change.patch).hunks) {
        const key = reviewKey(change, hunk.id)
        if (!this.deps.getReviewHunks()[key]) this.deps.post({ type: "reviewHunkState", key, state: "accepted" })
      }
    }
  }

  private turnDiffTimer?: ReturnType<typeof setTimeout>
  private turnDiffSettleTimer?: ReturnType<typeof setTimeout>
  private turnDiffRunning = false
  private turnDiffWanted = false
  /** The turn the next read of the diff finishes: one made once the turn has ended and the server has had its time. */
  private turnDiffClosing?: string
  /**
   * Raised when the reads owed so far are called off (a revert, another chat)
   * and when an interrupted turn is taken up again: a read under way then
   * lets its answer go, and an older taking-up stops.
   */
  private turnDiffEpoch = 0

  /**
   * Reads the running turn's diff soon; steps that end close together share
   * one read. A server that announces the diff is read at once, one that
   * does not after the time it was seen to need.
   */
  private queueTurnDiff(delay = TURN_DIFF_DEBOUNCE_MS) {
    if (this.keeping) return
    this.turnDiffTimer ??= setTimeout(() => {
      this.turnDiffTimer = undefined
      void this.readTurnDiff()
    }, delay)
  }

  private stopTurnDiffReads() {
    for (const timer of [this.turnDiffTimer, this.turnDiffSettleTimer]) if (timer) clearTimeout(timer)
    this.turnDiffTimer = undefined
    this.turnDiffSettleTimer = undefined
    this.turnDiffClosing = undefined
    this.turnDiffEpoch++
  }

  /**
   * Takes the turn's diff into the before-copy review: files it does not hold
   * get a before-copy, the ones it holds follow what the agent wrote.
   */
  private async readTurnDiff() {
    if (this.turnDiffRunning) {
      this.turnDiffWanted = true
      return
    }
    this.turnDiffRunning = true
    const closing = this.turnDiffClosing
    this.turnDiffClosing = undefined
    const epoch = this.turnDiffEpoch
    let read = false
    try {
      const backend = this.deps.servers.currentBackend()
      const sessionID = this.deps.getSessionID()
      const conversation = this.deps.getActiveConversationID()
      const turn = this.deps.getMessages().findLast((message) => message.role === "user")?.backendID
      if (!backend || !sessionID || !turn) return
      const res = await backend.api.session.diff(sessionID, turn)
      if (epoch !== this.turnDiffEpoch || this.deps.getSessionID() !== sessionID || this.deps.getActiveConversationID() !== conversation) return
      if (!res.data) {
        log("review: the turn's diff could not be read", res.error)
        return
      }
      const remote = backend.workspace && backend.workspace.uri.scheme !== "file" ? backend.workspace.uri : undefined
      const root = remote ? remote.with({ path: res.data.root }) : vscode.Uri.file(res.data.root)
      const targets = res.data.files.flatMap((diff) => {
        const parts = diff.file.split("/")
        if (parts.includes("..")) return []
        const uri = vscode.Uri.joinPath(root, ...parts)
        const shown = relativeToCwd(backend.directory, uri.fsPath)
        // Tool results spell the same file as an absolute path or relative
        // to the git root, depending on the tool, and a Windows drive letter
        // in either case.
        const drive = /^[A-Za-z]:/.test(uri.fsPath) ? [uri.fsPath[0]!.toUpperCase() + uri.fsPath.slice(1), uri.fsPath[0]!.toLowerCase() + uri.fsPath.slice(1)] : []
        const names = [...new Set([uri.fsPath, ...drive, diff.file])].filter((name) => name !== shown)
        return [{ uri: uri.toString(), path: shown, names, diff }]
      })
      // A file the agent changed back to what it was leaves the diff.
      await this.baselines.follow()
      if ((await this.baselines.seed(targets)).length) this.settleTrackedToolResults()
      read = this.deps.getActiveConversationID() === conversation
    } catch (e) {
      log("review: reading the turn's diff failed", e)
    } finally {
      this.turnDiffRunning = false
      if (read && closing !== undefined && closing === this.unreadTurn && !this.agentWorking) {
        this.unreadTurn = undefined
        this.queueBaselineSave()
      }
      if (this.turnDiffWanted) {
        this.turnDiffWanted = false
        this.queueTurnDiff()
      }
    }
  }

  private reviewSyncTimer?: ReturnType<typeof setTimeout>

  /**
   * Debounced entry to syncReviewHunks. Review-relevant events arrive in
   * bursts — tool closures during a streaming turn, one reviewHunkState post
   * per hunk from Keep/Undo-all — and each pass costs a full extract +
   * aggregate plus an fs.stat per changed path, so bursts must collapse into
   * one pass. Events landing inside the window ride the pending timer.
   */
  private queueReviewHunkSync() {
    this.reviewSyncTimer ??= setTimeout(() => {
      this.reviewSyncTimer = undefined
      this.syncReviewHunks().catch((e) => log("review hunk sync failed", e))
    }, REVIEW_SYNC_DEBOUNCE_MS)
  }

  private async syncReviewHunks() {
    if (this.keeping) {
      // Marked as kept, so they are not waiting once the review is back.
      this.keepToolResults()
      return
    }
    // All editor-side review UI (line highlights, ghost-text deletions,
    // unlocatable banner) was removed — review actions live exclusively in
    // the Review Card now. This sync only purges hunks for files that have
    // been deleted on disk so they don't linger in the panel.
    this.settleTrackedToolResults()
    const changes = turnChanges(this.deps.getMessages()).filter((change) => isTextReviewPathName(change.path))
    if (!changes.length) return
    await this.purgeMissingFileHunks(changes)
  }
}
