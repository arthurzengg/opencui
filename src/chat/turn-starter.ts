import * as vscode from "vscode"
import * as path from "path"
import { readConfigMode, type ServerManager, type Backend } from "../server"
import type { Preferences } from "../preferences"
import type { Subscription, Toast } from "./stream"
import { getEditorContext, formatContextHeader } from "../context"
import { log } from "../output"
import { getWorkspaceRoots, primaryWorkspaceRoot } from "../workspace-root"
import type { Attachment, ChatMessage, ConversationMention, Outbound, WorkspaceInfo } from "../protocol"
import { BUILTIN_COMMAND_NAMES } from "./builtin-commands"
import type { BuiltinRunners } from "./builtin-runners"
import type { ConversationManager } from "./conversation-manager"
import type { PromptBody } from "../backend/api"
import type { SubagentDispatch } from "./subagent-dispatch"
import type { ReviewController } from "../review/controller"
import { attachableConversationIDs, buildPrompt, mentionFiles, readMentions, readConversationMentions, parseMention } from "./prompt-builder"
import { buildManifest } from "../workspace-context/manifest"
import { collectAutoContext } from "../workspace-context/collector"
import type { RecentEditsTracker } from "../workspace-context/recent-edits"
import { readContextSettings } from "../workspace-context/budget"
import { classifyTerminal } from "../agents/task-store"

/**
 * What starting a turn needs of ChatView: its collaborators as they are, its
 * own fields as closures so they stay private (the pattern of
 * {@link BuiltinRunners}).
 */
export type TurnStarterDeps = {
  servers: ServerManager
  prefs: Preferences
  manager: ConversationManager
  recentEdits: RecentEditsTracker
  review: Pick<ReviewController, "turnStarted" | "beforeRevert" | "filesReverted">
  subagentDispatch: Pick<SubagentDispatch, "clearFailedRows">
  builtinRunners: Pick<BuiltinRunners, "run">
  post: (msg: Outbound) => void
  getSessionID: () => string | undefined
  setSessionID: (id: string) => void
  getSubscription: () => Subscription | undefined
  attachSubscription: (backend: Backend, sessionID: string) => Promise<void>
  getMessages: () => ChatMessage[]
  setMessages: (messages: ChatMessage[]) => void
  clearReviewHunks: () => void
  saveActive: () => void
  sendConversationState: () => void
  postConversationsList: () => void
  /** A turn is in flight from here on; only `postIdle` ends it. */
  markTurnActive: () => void
  /** A new turn diverges the history: nothing is left to redo. */
  clearRedoStack: () => void
  /** The bubble just posted waits for the id the server gives its message. */
  setPendingUserBackendID: (userMessageID: string) => void
  /** A new turn outlives the last Stop: its background sweep must not abort the sessions this turn uses. */
  supersedeAbortDrain: () => void
  postIdle: () => void
  surfaceToast: (toast: Toast) => void
  stashAttachments: (messageID: string, attachments?: Attachment[]) => Promise<Attachment[] | undefined>
  attachmentPartUrl: (a: Attachment) => string | undefined
  /** A custom command of the same name shadows a built-in. */
  isCustomCommand: (name: string) => boolean
  newSession: () => Promise<void>
}

/**
 * Ids were "u_" + Date.now(). Two bubbles minted in the same millisecond
 * shared an id, and the transcript keys its turns by it, so React orphaned
 * one of them: a bubble no restore could remove (#706).
 */
function mintUserMessageID(): string {
  return "u_" + crypto.randomUUID()
}

/**
 * Starts a turn from what the user submits: a prompt, a slash command, a
 * sent prompt edited in place. It posts the user's bubble, makes sure the
 * session and its stream exist, builds what the server is sent and
 * dispatches it; the stream owns the turn from there. A turn that never
 * reached the server is settled here, since no event will.
 */
export class TurnStarter {
  constructor(private deps: TurnStarterDeps) {}

  // ChatView's own, read anew at every use: starting a turn spans awaits,
  // and the open conversation can change under it.
  private get sessionID(): string | undefined {
    return this.deps.getSessionID()
  }
  private set sessionID(id: string) {
    this.deps.setSessionID(id)
  }
  private get subscription(): Subscription | undefined {
    return this.deps.getSubscription()
  }
  private get messages(): ChatMessage[] {
    return this.deps.getMessages()
  }
  private set messages(messages: ChatMessage[]) {
    this.deps.setMessages(messages)
  }

  async handleSend(text: string, mentions?: string[], attachments?: Attachment[], conversationMentions?: ConversationMention[]) {
    // A new turn supersedes any in-flight abort drain from a prior Stop so it
    // can't abort the session tree the new turn is about to (re)use.
    this.deps.supersedeAbortDrain()
    this.deps.markTurnActive()
    this.deps.clearRedoStack() // a new turn diverges the history; nothing to redo
    const ctx = getEditorContext()
    const label = formatContextHeader(ctx)
    const userMessageID = mintUserMessageID()
    this.deps.review.turnStarted(userMessageID)
    // The message persists every chip pair as written — the edit flow rebuilds
    // label→id bindings from them. Self-mentions and duplicate chips are
    // filtered out of what the PROMPT attaches, never out of the message.
    const attachedConversationIDs = attachableConversationIDs(
      conversationMentions,
      this.deps.manager.getActiveID(),
    )
    this.deps.setPendingUserBackendID(userMessageID)
    this.deps.post({
      type: "userMessage",
      id: userMessageID,
      text,
      ref: { path: ctx.filePath, label },
      attachments,
      mentions,
      conversationMentions: conversationMentions?.length ? conversationMentions : undefined,
    })
    this.updateTitleFromPrompt(text)
    // After the optimistic bubble post (attachment writes must not delay the
    // user's message appearing) but before the prompt parts are built, which
    // prefer the stored copy over inline base64.
    const storedAttachments = await this.deps.stashAttachments(userMessageID, attachments)

    let backend: Backend
    try {
      backend = await this.deps.servers.ensure()
    } catch (e) {
      this.deps.post({ type: "connected", connected: false, error: (e as Error).message })
      this.failSend((e as Error).message || "Could not start the opencode server.")
      return
    }

    if (!this.sessionID) {
      const sessionID = await this.createSessionForSend(backend)
      if (!sessionID) return
      this.sessionID = sessionID
      this.deps.manager.updateActive((conversation) => ({ ...conversation, sessionID: this.sessionID }))
      await this.deps.manager.flushPersist()
      log("created session", this.sessionID)
      await this.deps.attachSubscription(backend, this.sessionID)
    } else if (!this.subscription) {
      await this.deps.attachSubscription(backend, this.sessionID)
    }

    await this.deps.subagentDispatch.clearFailedRows()

    const sel = this.deps.prefs.get()
    const settings = readContextSettings(vscode.workspace.getConfiguration("opencui"))
    const symbolFocus = collectSymbolFocus(ctx.relativePath, mentions)
    // A server that takes a mentioned file as a file of the prompt gets it
    // that way; elsewhere its text goes into the context part (#844).
    const asFiles = backend.api.mentionsAsFiles
    const [mentionResult, auto] = await Promise.all([
      readMentions(mentions, settings.maxMentionBytes, { asFiles }),
      backend.workspace
        ? collectAutoContext({
            workspace: backend.workspace,
            recentEdits: this.deps.recentEdits,
            symbolFocus,
            enabled: settings.enabled,
            maxAutoBytes: settings.maxAutoBytes,
          })
        : Promise.resolve({ items: [], blocks: [] }),
    ])
    const manifest = buildManifest({
      workspace: backend.workspace,
      workspaceInfo: this.workspaceInfo(),
      configMode: backend.configMode,
      editor: ctx,
      mentions,
      attachments,
      mentionBytes: mentionResult.bytes,
    })
    // Merge automatic collector items into the manifest. The auto-context
    // builder already classified them by source / status / priority.
    manifest.items.push(...auto.items)
    for (const item of auto.items) {
      if (item.status === "included") manifest.totals.includedItems += 1
      if (item.status === "truncated") {
        manifest.totals.includedItems += 1
        manifest.totals.truncatedItems += 1
      }
      if (item.status === "skipped") manifest.totals.skippedItems += 1
      if (item.bytes && (item.status === "included" || item.status === "truncated")) {
        manifest.totals.includedBytes += item.bytes
      }
    }
    // Tag capped/failed mentions explicitly so the manifest shows them.
    for (const rel of mentionResult.capped) {
      manifest.items.push({
        id: `mention_skipped_${rel}`,
        source: "mention",
        kind: "file",
        label: rel,
        path: parseMention(rel).path,
        reason: "Skipped: per-prompt mention cap exceeded",
        status: "skipped",
      })
      manifest.totals.skippedItems += 1
    }
    for (const rel of mentionResult.failed) {
      manifest.items.push({
        id: `mention_failed_${rel}`,
        source: "mention",
        kind: "file",
        label: rel,
        path: parseMention(rel).path,
        reason: "Skipped: file unreadable (ENOENT or permission denied)",
        status: "skipped",
      })
      manifest.totals.skippedItems += 1
    }
    const convResult = readConversationMentions(
      attachedConversationIDs,
      (id) => this.deps.manager.getMessages(id),
      (id) => this.deps.manager.getTitle(id),
    )
    for (const [id, info] of Object.entries(convResult.bytes)) {
      const title = this.deps.manager.getTitle(id) ?? id
      manifest.items.push({
        id: `conv_mention_${id}`,
        source: "conversation",
        kind: "conversation",
        label: title,
        reason: "Past conversation attached via @-mention",
        status: info.truncated ? "truncated" : "included",
        bytes: info.included,
      })
      manifest.totals.includedItems += 1
      manifest.totals.includedBytes += info.included
      if (info.truncated) manifest.totals.truncatedItems += 1
    }
    for (const id of convResult.capped) {
      manifest.items.push({
        id: `conv_capped_${id}`,
        source: "conversation",
        kind: "conversation",
        label: this.deps.manager.getTitle(id) ?? id,
        reason: "Skipped: conversation mention byte cap exceeded",
        status: "skipped",
      })
      manifest.totals.skippedItems += 1
    }
    for (const id of convResult.failed) {
      manifest.items.push({
        id: `conv_failed_${id}`,
        source: "conversation",
        kind: "conversation",
        label: id,
        reason: "Skipped: conversation not found",
        status: "skipped",
      })
      manifest.totals.skippedItems += 1
    }
    manifest.totals.budgetBytes = settings.maxBytes
    if (settings.showManifest) {
      this.deps.post({ type: "userMessageContext", id: userMessageID, context: manifest })
    }
    const parts: Array<Record<string, unknown>> = []
    if (storedAttachments) {
      for (const a of storedAttachments) {
        const url = this.deps.attachmentPartUrl(a)
        if (!url) {
          log("attachment has no resolvable source, skipping part", a.filename)
          continue
        }
        parts.push({
          type: "file",
          mime: a.mime,
          filename: a.filename,
          url,
        })
      }
    }
    const prompt = buildPrompt(
      text,
      ctx,
      [asFiles ? undefined : mentionResult.block, convResult.block].filter(Boolean).join("\n\n") || undefined,
      backend.workspace,
      auto.blocks,
    )
    if (prompt.context) parts.push({ type: "text", text: prompt.context, synthetic: true })
    parts.push({ type: "text", text: prompt.text })
    const body: PromptBody = {
      parts: parts as PromptBody["parts"],
    }
    if (asFiles && mentionResult.files.length) {
      body.mentionFiles = mentionFiles(prompt.text, mentions ?? [], mentionResult.files)
    }
    if (sel.agent) body!.agent = sel.agent
    if (sel.modelProviderID && sel.modelID) {
      body!.model = { providerID: sel.modelProviderID, modelID: sel.modelID }
    }
    if (sel.modelVariant) {
      // `variant` is a **top-level** sibling of `model` on opencode's
      // PromptInput schema — NOT nested inside the model object (see
      // opencode source `packages/opencode/src/session/prompt.ts` →
      // `ModelRef = Schema.Struct({ providerID, modelID })` and
      // `PromptInput = Schema.Struct({ ..., model: …, variant:
      // Schema.optional(Schema.String), … })`). Our bundled
      // `@opencode-ai/sdk` types haven't been regenerated to expose
      // this field yet; the HTTP server accepts it regardless.
      ;(body as unknown as { variant?: string }).variant = sel.modelVariant
    }
    const modelLog =
      sel.modelProviderID && sel.modelID
        ? `${sel.modelProviderID}/${sel.modelID}${sel.modelVariant ? `:${sel.modelVariant}` : ""}`
        : "default"
    log("prompt dispatch", { sessionID: this.sessionID, agent: sel.agent ?? "default", model: modelLog })
    try {
      this.subscription?.turnStarting()
      const res = await backend.api.session.promptAsync(this.sessionID, body)
      if (!res.error) this.subscription?.expectTurn()
      if (res.error) {
        log("prompt failed", res.status, res.error)
        // A session deleted from the TUI or another window leaves a bound
        // conversation that can never send again; name that instead of the
        // generic rejection so the user knows to delete it (#660).
        this.failSend(
          res.status === 404
            ? "This chat's opencode session no longer exists; it may have been deleted from the TUI or another window. Delete this chat or start a new one."
            : "opencode rejected the prompt; see the output log for details.",
        )
      }
    } catch (e) {
      log("prompt call threw", e)
      this.failSend((e as Error).message || "Could not reach the opencode server.")
    }
    // No further UI action here — the SSE subscription owns assistant lifecycle.
  }

  /**
   * Unstick a turn that failed without producing SSE events. A send that
   * never reached opencode emits no session.idle, so the webview's `busy`
   * would never clear (permanent "Working…"): post idle + toast.
   * classifyTerminal keeps an "Aborted" outcome quiet (no toast), mirroring
   * onSessionError.
   */
  failTurnUnstick(message: string, toastTitle: string) {
    const classified = classifyTerminal(message)
    this.deps.postIdle()
    if (classified.status === "error") {
      this.deps.surfaceToast({ variant: "error", title: toastTitle, message })
    }
  }

  private failSend(message: string) {
    this.failTurnUnstick(message, "Send failed")
  }

  /**
   * Create the opencode session for a first send. Returns undefined after
   * routing the failure through failSend — a session that was never created
   * produces no SSE events, so the caller must stop instead of dispatching.
   */
  private async createSessionForSend(backend: Backend): Promise<string | undefined> {
    try {
      const created = await backend.api.session.create()
      if (created.error || !created.data) {
        log("session.create failed", created.error)
        this.failSend("opencode could not create a session; see the output log for details.")
        return undefined
      }
      return created.data.id
    } catch (e) {
      log("session.create threw", e)
      this.failSend((e as Error).message || "Could not reach the opencode server.")
      return undefined
    }
  }

  /**
   * Run an opencode custom command. Unlike handleSend this skips the entire
   * auto-context/manifest pipeline: `session.command` takes no `parts`, so the
   * server expands the command's own template (including its `!shell` / `@file`
   * substitutions) and runs the turn. The existing SSE subscription renders it.
   */
  async handleRunCommand(command: string, args: string) {
    // A built-in (/compact, /undo, …) maps to a dedicated session endpoint,
    // not session.command — unless a custom command of the same name shadows it.
    if (!this.deps.isCustomCommand(command) && BUILTIN_COMMAND_NAMES.has(command)) {
      await this.handleBuiltinCommand(command)
      return
    }
    this.deps.markTurnActive()
    this.deps.clearRedoStack() // a custom-command turn diverges the history
    const ctx = getEditorContext()
    const label = formatContextHeader(ctx)
    const userMessageID = mintUserMessageID()
    this.deps.review.turnStarted(userMessageID)
    // Show the typed invocation, never the expanded template — the SSE
    // onUserMessage only associates the backend id, it never rewrites the text.
    const display = "/" + command + (args ? " " + args : "")
    this.deps.setPendingUserBackendID(userMessageID)
    this.deps.post({
      type: "userMessage",
      id: userMessageID,
      text: display,
      ref: { path: ctx.filePath, label },
    })
    this.updateTitleFromPrompt(display)

    let backend: Backend
    try {
      backend = await this.deps.servers.ensure()
    } catch (e) {
      this.deps.post({ type: "connected", connected: false, error: (e as Error).message })
      this.failSend((e as Error).message || "Could not start the opencode server.")
      return
    }

    if (!this.sessionID) {
      const sessionID = await this.createSessionForSend(backend)
      if (!sessionID) return
      this.sessionID = sessionID
      this.deps.manager.updateActive((conversation) => ({ ...conversation, sessionID: this.sessionID }))
      await this.deps.manager.flushPersist()
      log("created session", this.sessionID)
      await this.deps.attachSubscription(backend, this.sessionID)
    } else if (!this.subscription) {
      await this.deps.attachSubscription(backend, this.sessionID)
    }

    // A command is a real main-agent turn (it can spawn subagents), so it
    // starts like a prompt's.
    await this.deps.subagentDispatch.clearFailedRows()

    const sel = this.deps.prefs.get()
    // session.command's `model` is a single "providerID/modelID" string, unlike
    // promptAsync's { providerID, modelID } object.
    const model = sel.modelProviderID && sel.modelID ? `${sel.modelProviderID}/${sel.modelID}` : undefined
    log("command dispatch", { sessionID: this.sessionID, command, agent: sel.agent ?? "default", model: model ?? "default" })
    const body = {
      command,
      arguments: args,
      ...(sel.agent ? { agent: sel.agent } : {}),
      ...(model ? { model } : {}),
    }
    if (sel.modelVariant) {
      // `variant` is a top-level field the command endpoint accepts (same as
      // promptAsync in handleSend); the bundled SDK types don't expose it yet.
      // Without this, custom /commands silently run at the model's default effort.
      ;(body as unknown as { variant?: string }).variant = sel.modelVariant
    }
    try {
      const res = await backend.api.session.command(this.sessionID, body)
      if (res.error) {
        log("command failed", res.error)
        this.failSend("opencode rejected the command; see the output log for details.")
      }
    } catch (e) {
      log("command call threw", e)
      this.failSend((e as Error).message || "Could not reach the opencode server.")
    }
    // No further UI action here — the SSE subscription owns assistant lifecycle.
  }

  /**
   * Dispatch an opencode built-in command to its dedicated session endpoint.
   * `/compact` and `/init` run a server-side turn (rendered via the existing
   * SSE subscription).
   */
  private async handleBuiltinCommand(command: string) {
    // `/mcp` opens the native MCP management picker — it is NOT a session turn,
    // so it posts no user bubble and does not ensure a backend here
    // (the command's own handler does). Delegating to the registered command
    // keeps a single source of truth for the picker.
    if (command === "mcp") {
      await vscode.commands.executeCommand("opencui.manageMcp")
      return
    }
    // `/provider` opens the native AI-provider management picker — same
    // no-bubble, no-backend-here contract as `/mcp`.
    if (command === "provider") {
      await vscode.commands.executeCommand("opencui.manageProviders")
      return
    }
    // `/new` starts a fresh chat — no backend needed (the next prompt creates the
    // session lazily), and it must not post a bubble.
    if (command === "new") {
      await this.deps.newSession()
      return
    }
    let backend: Backend
    try {
      backend = await this.deps.servers.ensure()
    } catch (e) {
      this.deps.post({ type: "connected", connected: false, error: (e as Error).message })
      return
    }
    await this.deps.builtinRunners.run(command, backend)
  }

  /** Post the typed-invocation bubble and start a built-in turn. */
  async beginBuiltinTurn(display: string) {
    this.deps.markTurnActive()
    this.deps.clearRedoStack() // a /compact or /init turn diverges the history
    const ctx = getEditorContext()
    const userMessageID = mintUserMessageID()
    this.deps.review.turnStarted(userMessageID)
    this.deps.setPendingUserBackendID(userMessageID)
    this.deps.post({
      type: "userMessage",
      id: userMessageID,
      text: display,
      ref: { path: ctx.filePath, label: formatContextHeader(ctx) },
    })
    this.updateTitleFromPrompt(display)
    await this.deps.subagentDispatch.clearFailedRows()
  }

  async handleEdit(webviewID: string, text: string, mentions?: string[], attachments?: Attachment[], conversationMentions?: ConversationMention[]) {
    const target = this.messages.find((m) => m.id === webviewID && m.role === "user")
    if (!target) {
      log("editMessage: user message not found", webviewID)
      return
    }
    const trimmed = text.trim()
    if (!trimmed) return

    if (target.backendID && this.sessionID) {
      // A failed revert means the opencode session still holds the original
      // turns; truncating and resending anyway would silently diverge the
      // panel from the model's context, so the edit is abandoned instead.
      let revertFailed = false
      try {
        const backend = await this.deps.servers.ensure()
        this.deps.review.beforeRevert()
        const res = await backend.api.session.revert(this.sessionID, { messageID: target.backendID })
        if (res.error) {
          log("session.revert failed", res.error)
          revertFailed = true
        } else {
          // Before the new turn begins, so the revert is not taken for its work.
          await this.deps.review.filesReverted()
        }
      } catch (e) {
        log("session.revert threw", e)
        revertFailed = true
      }
      if (revertFailed) {
        void vscode.window.showErrorMessage("Failed to edit the message. The conversation is unchanged.")
        return
      }
    } else {
      log("editMessage: no backendID — truncating locally only", webviewID)
    }

    const idx = this.messages.findIndex((m) => m.id === webviewID)
    if (idx >= 0) {
      this.messages = this.messages.slice(0, idx)
      this.deps.clearReviewHunks()
      this.deps.saveActive()
      this.deps.sendConversationState()
    }

    await this.handleSend(trimmed, mentions, attachments, conversationMentions)
  }

  private updateTitleFromPrompt(text: string) {
    if (this.deps.manager.updateTitleFromPrompt(text, this.messages.length)) {
      this.deps.postConversationsList()
    }
  }

  private workspaceInfo(): WorkspaceInfo | undefined {
    const root = primaryWorkspaceRoot()
    if (!root) return undefined
    const all = getWorkspaceRoots()
    return {
      name: root.name,
      root: root.fsPath,
      isDefault: root.isDefault,
      multiRoot: all.length > 1,
      configMode: readConfigMode(vscode.workspace.getConfiguration("opencui")),
    }
  }
}

function collectSymbolFocus(activeRel: string | undefined, mentions: string[] | undefined): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (p: string | undefined) => {
    if (!p) return
    if (path.isAbsolute(p)) return
    if (seen.has(p)) return
    seen.add(p)
    out.push(p)
  }
  push(activeRel)
  for (const m of mentions ?? []) {
    push(parseMention(m).path)
  }
  return out
}
