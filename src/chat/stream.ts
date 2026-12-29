import type { Backend } from "../server"
import type { SessionRetryInfo } from "../protocol"
import { log } from "../output"
import { callTime } from "./wire-format"
import { carriesStack, sessionErrorText } from "./turn-error"

export type ToolUpdate = {
  callID: string
  tool: string
  status: "pending" | "running" | "completed" | "error"
  title?: string
  input?: Record<string, unknown>
  metadata?: Record<string, unknown>
  output?: string
  error?: string
  /** When the call started and ended, in epoch ms, as the server recorded it. */
  time?: { start: number; end?: number }
}

export type PermissionRequest = {
  id: string
  /** The session that asks, when it is a subagent's and not the open one. */
  childSessionID?: string
  title: string
  pattern?: string | string[]
  /** The permission key (`bash`, `edit`, `external_directory`, ...) and the patterns asked for. */
  permission: string
  patterns: string[]
  /** What an "always" answer covers, chosen by the tool: `git *` for `git status`. */
  always: string[]
}

function stringList(value: unknown): string[] {
  if (typeof value === "string") return [value]
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []
}

export type QuestionOption = {
  label: string
  description: string
}

export type QuestionInfo = {
  question: string
  header: string
  options: QuestionOption[]
  /** Allow selecting multiple options (default false). */
  multiple?: boolean
  /** Allow typing a custom free-text answer (default true). */
  custom?: boolean
}

export type QuestionRequest = {
  id: string
  sessionID: string
  questions: QuestionInfo[]
}

export type Toast = {
  title?: string
  message: string
  variant: "info" | "success" | "warning" | "error"
  /** Hint in milliseconds; we don't enforce this on the host side. */
  duration?: number
}

export type MessageUsage = {
  model?: string
  providerID?: string
  modelID?: string
  cost?: number
  tokens?: { input: number; output: number; reasoning: number; cacheRead?: number; cacheWrite?: number }
}

export type StreamHandlers = {
  /** Fired when the SSE connection is open and subscribed. */
  onReady?: () => void
  /** Fired when a new user message is observed for this session. */
  onUserMessage?: (messageID: string) => void
  /**
   * Fired each time the server says it has worked out what a turn changed in
   * the working tree. A 1.x server keeps that diff on the turn's user message
   * and announces it after every step that changed files, and once more after
   * the turn has ended.
   */
  onTurnDiff?: () => void
  /** Fired when a new assistant message appears for this session. */
  onAssistantStart?: (messageID: string) => void
  /** Fired once when an assistant message is flagged as opencode's compaction summary. */
  onAssistantSummary?: (messageID: string) => void
  /** Fired once when an assistant message is marked finished or errored. */
  onAssistantEnd?: (messageID: string, payload: { usage?: MessageUsage; finish?: string; error?: string }) => void
  /**
   * Fired when a step that goes on to run tools says what it used. Every
   * step of a turn is a message of its own and a request the provider bills,
   * and such a step never ends for `onAssistantEnd` (#827).
   */
  onAssistantUsage?: (messageID: string, usage: MessageUsage) => void
  /** Text-field deltas for a specific assistant message. */
  onTextDelta: (messageID: string, delta: string) => void
  onReasoningDelta?: (messageID: string, delta: string) => void
  /** Tool state transitions, scoped to the owning assistant message. */
  onTool?: (messageID: string, update: ToolUpdate) => void
  onPatch?: (messageID: string, files: string[], diff?: string) => void
  onFileRead?: (messageID: string, filename: string) => void
  onPermissionNeeded?: (permission: PermissionRequest) => void
  /** Fired when a permission is answered — by us, or by anything else holding the session. */
  onPermissionResolved?: (permissionID: string) => void
  onQuestionAsked?: (question: QuestionRequest) => void
  /** Fired when a question is answered (by us or another client) or rejected. */
  onQuestionResolved?: (requestID: string) => void
  /**
   * Fired when opencode removes a message from the session (revert, redo,
   * internal truncation). Lets the webview drop a still-pending row that
   * would otherwise sit there as a ghost "Working…" indicator.
   */
  onMessageRemoved?: (messageID: string) => void
  /** Fired for opencode toasts (`tui.toast.show`). */
  onToast?: (toast: Toast) => void
  onSessionError?: (message: string) => void
  onSessionIdle?: () => void
  onSessionBusy?: () => void
  /**
   * Fired with the details when opencode reports a `retry` session status,
   * and with undefined once the session shows progress again (#611).
   */
  onSessionRetry?: (retry: SessionRetryInfo | undefined) => void
  /** opencode rebuilt its provider and model catalog (#613). */
  onCatalogUpdated?: () => void
  /**
   * Fired exactly once when the SSE connection ends for any reason other
   * than a deliberate `Subscription.abort()` — transport error or the server
   * closing the stream (e.g. the opencode process died). After this fires no
   * further events will arrive on this subscription; the owner must drop it
   * and re-subscribe to keep receiving events.
   */
  onStreamClosed?: (reason: "error" | "ended") => void
  /**
   * Optional second routing branch for child (subagent) sessions. The
   * SSE stream is process-wide (`client.global.event()` returns every
   * session's events), so we can listen for child-session lifecycle
   * without opening a second connection — subscribers register child
   * sessionIDs via `Subscription.addChildSession()` and the events
   * arrive here. `messageInfo` only flows for assistant-role
   * `message.updated` events; the rest are pure lifecycle signals.
   */
  onChildSessionEvent?: (event: ChildSessionEvent) => void
  /**
   * Fired when a `session.created` (or `session.updated`) event arrives
   * for a session whose `parentID` matches our parent — i.e. a subagent
   * spawned by our session. Subscribers can `addChildSession(info.id)` so
   * subsequent tool/patch events get routed to `onChildSessionEvent`.
   *
   * Why this exists: opencode's built-in `task` tool dispatches a child
   * session but doesn't always surface `metadata.sessionId` on the parent's
   * tool call early enough to register the child via the metadata-based
   * promotion path in `SubagentTracker`. Listening for `session.created`
   * with a matching parent is a stricter signal — it fires the moment the
   * subagent's session record is written, so we never miss its events.
   */
  onChildSessionDiscovered?: (info: ChildSessionInfo) => void
  onSessionTitleUpdate?: (title: string) => void
}

export type ChildSessionInfo = {
  id: string
  parentID: string
  title?: string
  /**
   * Agent the child runs as. opencode 2.x stamps it on the session at
   * creation; 1.x only encodes it in the title (`(@<agent> subagent)`).
   */
  agent?: string
}

/**
 * Events surfaced to `onChildSessionEvent` for sessions registered via
 * `Subscription.addChildSession()`. Modeled after the minimum the
 * subagent tracker + review aggregator need to mirror a child session's
 * lifecycle and file changes onto the parent's chat record:
 *   - `busy` — first sign the child session has started executing
 *   - `idle` — child session reports it has nothing in flight
 *   - `error` — child session reported an opencode-side session error
 *   - `assistantEnd` — final assistant message with optional usage
 *     (so the tracker can pick up model + token usage on completion)
 *   - `tool` — terminal tool transition on the child. Carries the full
 *     ToolUpdate so subagent file edits feed into the Review Panel via
 *     the same path as parent tool blocks.
 *   - `patch` — child emitted an `apply_patch`/patch part. Same usage as
 *     `tool` but for whole-tree diffs.
 */
export type ChildSessionEvent =
  | { type: "busy"; sessionID: string }
  | { type: "idle"; sessionID: string }
  | { type: "error"; sessionID: string; message: string }
  | {
      type: "assistantEnd"
      sessionID: string
      messageID: string
      finish?: string
      usage?: MessageUsage
      error?: string
    }
  | {
      type: "tool"
      sessionID: string
      messageID: string
      update: ToolUpdate
    }
  | {
      type: "patch"
      sessionID: string
      messageID: string
      files: string[]
      diff?: string
    }

export type Subscription = {
  ready: Promise<void>
  abort: () => void
  /**
   * A prompt is about to go out, and then was accepted. From there the
   * session counts as running for the watchdog, though it has not said so:
   * a server can refuse a prompt with errors alone, or with nothing the
   * stream carries, and the turn waited for an end that was not coming
   * (#831). A session that stays silent is asked about like one gone quiet;
   * one that was heard to refuse the prompt, at once. `expectTurn` does
   * nothing when the session has shown life or gone idle since
   * `turnStarting`.
   */
  turnStarting: () => void
  expectTurn: () => void
  /**
   * Register a child sessionID we want lifecycle events for. Re-adding
   * the same id is a no-op. Use `removeChildSession()` once the
   * tracker is done with it; staying subscribed past completion is
   * harmless (the child session simply stops emitting), but the
   * tracker uses removal to bound its internal map.
   */
  addChildSession: (sessionID: string) => void
  removeChildSession: (sessionID: string) => void
}

export type SubscriptionOptions = {
  /**
   * Watchdog interval. If no SSE events arrive for this many milliseconds
   * while we believe the session is busy, the host actively polls
   * `/session/status` to recover from a dropped/missed `session.idle`.
   * Defaults to 30 s; tests pass shorter values.
   */
  watchdogMs?: number
  /**
   * How long `ready` waits for the server's first event before it resolves
   * anyway, so a stream that says nothing cannot hold a send back for good.
   * Defaults to 3 s; tests pass shorter values.
   */
  readyWaitMs?: number
  /**
   * Dedup/offset state for the session, owned by the caller so a re-attach
   * after stream loss resumes where the dead subscription left off. A fresh
   * subscription with empty state treats the in-flight assistant message as
   * new (duplicate `onAssistantStart`) and re-emits the full text of any
   * part opencode re-delivers (#585). Omit for a one-shot subscription.
   */
  state?: SessionStreamState
}

/**
 * Everything `subscribeSession` remembers about a session in order to turn
 * opencode's at-least-once, full-snapshot events into exactly-once deltas.
 * Keyed by ids that are unique across sessions, so sharing one object across
 * re-subscriptions of the same session is safe; sharing across sessions is
 * merely wasteful.
 */
export type SessionStreamState = {
  sessionID: string
  /** partID → characters already emitted as deltas. */
  seenLen: Map<string, number>
  /**
   * partID → part type, recorded from the `message.part.updated` opencode
   * publishes when it creates the part. A `message.part.delta`'s `field` is
   * the property name on the part (`"text"` for reasoning parts too), so the
   * delta alone cannot say whether it is thinking or answer.
   */
  partKinds: Map<string, "text" | "reasoning">
  seenAssistantMessages: Set<string>
  summaryFlagged: Set<string>
  seenUserMessages: Set<string>
  assistantFinished: Set<string>
  seenPatches: Set<string>
  /**
   * messageID → tool part IDs still pending/running. Defers per-message
   * `assistantEnd` until every tool call terminates: some providers return
   * `finish: "stop"` while the message still has running tool parts, so the
   * finish reason alone isn't sufficient.
   */
  activeToolParts: Map<string, Set<string>>
  /** messageID → payload waiting on tool-part completion before assistantEnd fires. */
  pendingFinish: Map<string, { finish: string; usage?: MessageUsage }>
  /** messageID → the figures last reported for a step that went on to run tools. */
  stepUsage: Map<string, string>
  /**
   * Replies that were already under way when the panel began to listen
   * again (#884). A text part of one that this state did not see open is
   * written when it closes: its increments start somewhere in the middle,
   * and the part's closing update carries all of it.
   */
  resumedMessages: Set<string>
  /**
   * Sessions we additionally route lifecycle events for (subagent
   * children). Distinct from the parent `sessionID` because parent routing
   * has rich per-message handlers; child routing only needs the small
   * `ChildSessionEvent` surface.
   */
  childSessions: Set<string>
  /** assistantEnd dedup for child sessions (parent has its own set). */
  childAssistantFinished: Set<string>
  /**
   * Every session seen created under this one, at any depth. A request for
   * the user's answer can come from any of them, and unlike `childSessions`
   * membership does not end when the tracker settles a subagent.
   */
  descendants: Set<string>
}

export function createSessionStreamState(sessionID: string): SessionStreamState {
  return {
    sessionID,
    seenLen: new Map(),
    partKinds: new Map(),
    seenAssistantMessages: new Set(),
    summaryFlagged: new Set(),
    seenUserMessages: new Set(),
    assistantFinished: new Set(),
    seenPatches: new Set(),
    activeToolParts: new Map(),
    pendingFinish: new Map(),
    stepUsage: new Map(),
    resumedMessages: new Set(),
    childSessions: new Set(),
    childAssistantFinished: new Set(),
    descendants: new Set(),
  }
}

/**
 * Points a stream state at a turn that went on out of the panel's sight
 * (#884): the replies the server lists, and for each of their text parts how
 * much of it the transcript now holds. The part's closing update is then
 * written from there on, and a part still open waits for it.
 */
export function resumeStreamState(state: SessionStreamState, resumed: { messageIDs: string[]; parts: Map<string, number> }): void {
  for (const id of resumed.messageIDs) state.resumedMessages.add(id)
  for (const [id, chars] of resumed.parts) {
    state.seenLen.set(id, chars)
    state.partKinds.delete(id)
  }
}

const DEFAULT_WATCHDOG_MS = 30_000
/** How long a subscription waits for a stream that has not said it is open. */
const DEFAULT_READY_WAIT_MS = 3_000
/** How soon after a refusal a session that never showed life is asked about. */
const REFUSED_CHECK_MS = 300
/** Said of a turn that ended with nothing heard of it. */
const UNHEARD_TURN = "opencode reported nothing for this prompt and is not running it. Check the selected model and agent, then send again."
/** Within this of a session error, the same error thrown again with its stack is that error. */
const ERROR_ECHO_MS = 2_000

function retryInfo(status: any): SessionRetryInfo {
  const action = status?.action
  return {
    attempt: typeof status?.attempt === "number" ? status.attempt : 0,
    message: typeof status?.message === "string" ? status.message : "",
    next: typeof status?.next === "number" ? status.next : 0,
    action:
      action && typeof action === "object" && typeof action.title === "string"
        ? {
            title: action.title,
            message: typeof action.message === "string" ? action.message : "",
            label: typeof action.label === "string" ? action.label : "",
            link: typeof action.link === "string" ? action.link : undefined,
          }
        : undefined,
  }
}

/**
 * Long-lived subscription to session events. Does NOT close on message finish —
 * stays open until abort() is called. This lets the UI capture follow-up
 * assistant turns that are auto-triggered by background-task reminders,
 * permission replies, or any other opencode-side continuation.
 *
 * Recovery: a watchdog timer arms while the session is observed busy and
 * resets on every routed event. If the timer fires (no SSE events for
 * `watchdogMs`), the host calls `client.session.status({ directory })`
 * directly — if opencode reports idle, we emit `onSessionIdle` ourselves.
 * Without this, a dropped SSE connection at the wrong moment leaves the
 * UI permanently in "Working…".
 */
export function subscribeSession(
  backend: Backend,
  sessionID: string,
  handlers: StreamHandlers,
  options: SubscriptionOptions = {},
): Subscription {
  const controller = new AbortController()
  const watchdogMs = options.watchdogMs ?? DEFAULT_WATCHDOG_MS

  const {
    seenLen,
    partKinds,
    seenAssistantMessages,
    summaryFlagged,
    seenUserMessages,
    assistantFinished,
    seenPatches,
    activeToolParts,
    pendingFinish,
    stepUsage,
    resumedMessages,
    childSessions,
    childAssistantFinished,
    descendants,
  } = options.state ?? createSessionStreamState(sessionID)

  // A subagent asks under its own session (recorded from 2.2.5 and 2.3.2),
  // and the request is the user's to answer in this panel all the same.
  // Taken for the open session only, it was dropped and the subagent waited
  // forever (#780).
  const inFamily = (id: unknown) =>
    id === sessionID || (typeof id === "string" && (descendants.has(id) || childSessions.has(id)))

  let watchdogTimer: ReturnType<typeof setTimeout> | null = null
  let busyTracked = false
  let stopped = false

  let readyResolve: () => void = () => {}
  let readyReject: (e: unknown) => void = () => {}
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve
    readyReject = reject
  })

  // Both clients connect only once the stream is read, and a server's first
  // words on it are `server.connected`. Ready before that, a prompt went out
  // ahead of the stream, and opencode replays nothing: a prompt the server
  // refused at once left its turn running forever (#831).
  let settled = false
  // Lets go of whoever waits on `ready`. `open` says how the stream is taken
  // to be open; without it the wait is only given up (the subscription was
  // dropped).
  const settleReady = (open?: string) => {
    if (settled) return
    settled = true
    clearTimeout(unanswered)
    if (open) {
      log(`[sse] connected for session ${sessionID} (${open})`)
      handlers.onReady?.()
    }
    readyResolve()
  }
  const unanswered = setTimeout(() => settleReady("no greeting"), options.readyWaitMs ?? DEFAULT_READY_WAIT_MS)

  void (async () => {
    try {
      const stream = await backend.api.events(controller.signal)
      for await (const evt of stream as AsyncIterable<{ payload?: unknown }>) {
        settleReady("greeted")
        const payload = eventPayload(evt.payload ?? evt)
        if (!payload?.type) continue
        route(payload.type, payload.properties)
      }
      if (controller.signal.aborted || stopped) return
      log(`[sse] stream ended for session ${sessionID}`)
      handlers.onStreamClosed?.("ended")
    } catch (e) {
      if (controller.signal.aborted || stopped) return
      log("event stream error", e)
      handlers.onSessionError?.((e as Error).message)
      settled = true
      clearTimeout(unanswered)
      readyReject(e)
      handlers.onStreamClosed?.("error")
    }
  })()

  function route(type: string, props: any) {
    // Token deltas arrive per-token; logging each one puts an appendLine on
    // the hottest path in the extension. Every other event type stays logged.
    if (type !== "message.part.delta") log(`[sse] ${type}`)
    // First, fan child-session events off to the subagent tracker (if
    // any registered). We do this BEFORE the parent-session switch so
    // events for sessions in both sets (unlikely, but possible) are
    // observed by both branches.
    routeChildSessionEvent(type, props)
    // Session-created / -updated with a matching parentID is our cue that
    // opencode just spawned a subagent. Notify the host so it can register
    // the child for routing — even if the parent's `task` tool metadata
    // never publishes the child sessionID, we still capture the child's
    // tool/patch events.
    if (type === "session.created" || type === "session.updated") {
      const info = props?.info
      if (typeof info?.id === "string" && (info.parentID === sessionID || descendants.has(info.parentID))) descendants.add(info.id)
    }
    if ((type === "session.created" || type === "session.updated") && handlers.onChildSessionDiscovered) {
      const info = props?.info
      if (info && typeof info === "object" && typeof info.id === "string" && info.parentID === sessionID) {
        handlers.onChildSessionDiscovered({
          id: info.id,
          parentID: info.parentID,
          title: typeof info.title === "string" ? info.title : undefined,
          agent: typeof info.agent === "string" ? info.agent : undefined,
        })
      }
    }
    switch (type) {
      case "message.updated":
        onMessageUpdated(props?.info)
        // Only an in-flight assistant message implies live work. opencode
        // sends trailing message.updated bookkeeping (finished assistant
        // rows, user-row rewrites) AFTER session.idle; letting those re-arm
        // the watchdog scheduled a spurious status poll + duplicate
        // onSessionIdle 30s after every settled turn. Turn-start arming is
        // covered by the busy session.status and part events that follow
        // within moments of a dispatch.
        if (props?.info?.role === "assistant" && !props?.info?.finish) {
          markActivity(props?.info?.sessionID)
        }
        return
      case "message.part.updated":
        onPartUpdated(props?.part)
        markActivity(props?.part?.sessionID)
        return
      case "message.part.delta":
        onPartDelta(props)
        markActivity(props?.sessionID)
        return
      // opencode <=1.17 emitted `permission.updated`; >=1.18 emits
      // `permission.asked` for the same request (#520). The name already
      // flipped once (#492 went the other way), so route both forever.
      case "permission.updated":
      case "permission.asked":
        onPermissionUpdated(props)
        markActivity(props?.sessionID)
        return
      case "permission.replied":
        onPermissionResolved(props)
        markActivity(props?.sessionID)
        return
      case "question.asked":
        onQuestionAsked(props)
        markActivity(props?.sessionID)
        return
      case "question.replied":
      case "question.rejected":
        onQuestionResolved(props)
        markActivity(props?.sessionID)
        return
      case "message.removed":
        // Revert bookkeeping, not live work — the send that follows a
        // revert arms the watchdog through its own busy/part events.
        onMessageRemoved(props)
        return
      case "tui.toast.show":
        return onToast(props)
      case "session.error":
        return onSessionError(props?.error, props?.sessionID)
      case "session.idle":
        if (props?.sessionID === sessionID) markIdle()
        return
      case "session.status":
        if (props?.sessionID !== sessionID) return
        if (props?.status?.type === "idle") {
          markIdle()
        } else if (props?.status?.type === "retry") {
          handlers.onSessionBusy?.()
          // markActivity clears a pending retry, so the flag is set after it.
          markActivity(sessionID)
          retryPending = true
          handlers.onSessionRetry?.(retryInfo(props.status))
        } else if (props?.status?.type) {
          handlers.onSessionBusy?.()
          markActivity(sessionID)
        }
        return
      case "session.created":
        return
      case "session.updated": {
        const info = props?.info
        if (
          info && typeof info === "object" &&
          info.id === sessionID &&
          typeof info.title === "string" && info.title
        ) {
          handlers.onSessionTitleUpdate?.(info.title)
        }
        return
      }
      case "catalog.updated":
        // Not session-scoped: the server rebuilt its catalog for everyone.
        handlers.onCatalogUpdated?.()
        return
      case "server.connected":
      case "server.heartbeat":
      case "session.next.agent.switched":
      case "session.next.model.switched":
      case "session.diff":
      case "project.updated":
      case "file.watcher.updated":
      case "sync":
        // Known opencode events we intentionally don't route. Listed
        // explicitly (instead of falling through to `default`) so the
        // output channel doesn't flood with `unhandled type:` lines for
        // every tick of routine opencode chatter.
        return
      default:
        // Unknown opencode event type — log so a new SDK event surfaces
        // in the output channel instead of silently vanishing. Add a
        // matching `case` above to actually route it (or to silence it,
        // if it's expected noise like the cases just above).
        log(`[sse] unhandled type: ${type}`)
        return
    }
  }

  function routeChildSessionEvent(type: string, props: any) {
    const childCb = handlers.onChildSessionEvent
    if (!childCb || childSessions.size === 0) return
    const childSid = extractSessionID(type, props)
    if (!childSid || !childSessions.has(childSid)) return
    switch (type) {
      case "session.idle":
        childCb({ type: "idle", sessionID: childSid })
        return
      case "session.status":
        if (props?.status?.type === "idle") {
          childCb({ type: "idle", sessionID: childSid })
        } else if (props?.status?.type) {
          childCb({ type: "busy", sessionID: childSid })
        }
        return
      case "session.error":
        childCb({
          type: "error",
          sessionID: childSid,
          message: props?.error?.data?.message ?? props?.error?.name ?? "session error",
        })
        return
      case "message.updated":
        // A child assistant message that just finished — surface usage
        // and any terminal error to the tracker. Also doubles as a
        // "subagent is alive" signal for busy detection.
        if (props?.info?.role === "assistant") {
          childCb({ type: "busy", sessionID: childSid })
          const mid = props.info.id as string | undefined
          if (!mid) return
          const dedupKey = `${childSid}|${mid}`
          if (props.info.error && !childAssistantFinished.has(dedupKey)) {
            childAssistantFinished.add(dedupKey)
            const err = props.info.error as { name?: string; data?: { message?: string } }
            childCb({
              type: "assistantEnd",
              sessionID: childSid,
              messageID: mid,
              error: err.data?.message ?? err.name ?? "unknown error",
              finish: props.info.finish,
            })
            return
          }
          if (props.info.finish && isTerminalFinish(props.info.finish) && !childAssistantFinished.has(dedupKey)) {
            childAssistantFinished.add(dedupKey)
            childCb({
              type: "assistantEnd",
              sessionID: childSid,
              messageID: mid,
              finish: props.info.finish,
              usage: extractUsage(props.info),
            })
          }
        }
        return
      case "message.part.updated": {
        // Any activity on the child means it is busy. Cheap "still
        // alive" signal that complements `session.idle` for tracker
        // hysteresis.
        childCb({ type: "busy", sessionID: childSid })
        const part = props?.part
        if (!part || typeof part !== "object") return
        const messageID = typeof part.messageID === "string" ? part.messageID : undefined
        if (!messageID) return
        if (part.type === "tool" && part.callID && part.tool && part.state) {
          const status = part.state.status as ToolUpdate["status"]
          if (status === "completed" || status === "error") {
            childCb({
              type: "tool",
              sessionID: childSid,
              messageID,
              update: {
                callID: part.callID,
                tool: part.tool,
                status,
                title: part.state.title,
                input: part.state.input,
                metadata: part.state.metadata,
                output: part.state.output,
                error: part.state.error,
                time: callTime(part.state.time),
              },
            })
          }
          return
        }
        if (part.type === "patch" && Array.isArray(part.files)) {
          childCb({
            type: "patch",
            sessionID: childSid,
            messageID,
            files: part.files,
            diff: typeof part.diff === "string" ? part.diff : undefined,
          })
        }
        return
      }
      case "message.part.delta":
        childCb({ type: "busy", sessionID: childSid })
        return
      case "permission.updated":
      case "permission.asked":
      case "permission.replied":
      case "question.asked":
      case "question.replied":
      case "question.rejected":
        // Answered through the parent route, which takes them for the whole family.
        return
      case "session.updated":
      case "session.created":
      case "message.removed":
        // Routine child-session chatter we don't act on. Silent so the
        // output channel stays readable — same contract as the parent
        // route's known-no-op cases above.
        return
      default:
        // Unknown event for a tracked child session — log and drop. Same
        // contract as the parent route's default branch.
        log(`[sse:child:${childSid}] unhandled type: ${type}`)
        return
    }
  }

  function extractSessionID(type: string, props: any): string | undefined {
    if (!props || typeof props !== "object") return undefined
    if (type === "message.updated") return props?.info?.sessionID
    if (type === "message.part.updated") return props?.part?.sessionID
    return props?.sessionID
  }

  /**
   * Monotonic count of busy-implying events. `runWatchdog` snapshots it
   * before its status poll and discards the answer if it moved — a poll
   * already in flight when a new turn starts must not deliver a stale
   * "idle" into the running turn.
   */
  let activityGen = 0
  let retryPending = false
  let lastSessionErrorAt = 0
  /** True from a prompt's dispatch until the session shows life or goes idle. */
  let unheard = false
  /** Whether the server has said why, in a session error, since that dispatch. */
  let refusalHeard = false

  function markActivity(eventSessionID: string | undefined) {
    if (eventSessionID !== sessionID) return
    activityGen++
    busyTracked = true
    unheard = false
    clearRetry()
    armWatchdog()
  }

  function clearRetry() {
    if (!retryPending) return
    retryPending = false
    handlers.onSessionRetry?.(undefined)
  }

  function markIdle() {
    busyTracked = false
    unheard = false
    clearWatchdog()
    clearRetry()
    handlers.onSessionIdle?.()
  }

  function clearWatchdog() {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer)
      watchdogTimer = null
    }
  }

  function armWatchdog() {
    clearWatchdog()
    if (!busyTracked || stopped) return
    watchdogTimer = setTimeout(runWatchdog, watchdogMs)
  }

  async function runWatchdog() {
    watchdogTimer = null
    if (stopped || !busyTracked) return
    const genAtPoll = activityGen
    log(`[watchdog] no SSE events for ${watchdogMs}ms, polling /session/status`)
    try {
      const result = await backend.api.session.status()
      // The poll's answer describes the moment it was asked. If the session
      // showed life while it was in flight (a new turn's events, or a real
      // session.idle already handled by markIdle), the stale answer must not
      // emit a bogus idle into the running turn — trust the live stream.
      if (stopped || !busyTracked) return
      if (activityGen !== genAtPoll) {
        armWatchdog()
        return
      }
      const statuses = (result?.data ?? {}) as Record<string, { type?: string } | undefined>
      const status = statuses[sessionID]
      if (!status || status.type === "idle") {
        log("[watchdog] server reports idle — emitting onSessionIdle")
        if (unheard && !refusalHeard) handlers.onSessionError?.(UNHEARD_TURN)
        markIdle()
        return
      }
      log(`[watchdog] server reports ${status.type} — re-arming`)
      unheard = false
      armWatchdog()
    } catch (err) {
      if (stopped) return
      log("[watchdog] poll failed, re-arming", err)
      armWatchdog()
    }
  }

  function onMessageUpdated(info: any) {
    if (!info || info.sessionID !== sessionID) return
    if (info.role === "user") {
      const uid = info.id as string | undefined
      if (uid && !seenUserMessages.has(uid)) {
        seenUserMessages.add(uid)
        handlers.onUserMessage?.(uid)
      }
      if (Array.isArray(info.summary?.diffs)) handlers.onTurnDiff?.()
      return
    }
    if (info.role !== "assistant") return
    const mid = info.id as string
    if (!seenAssistantMessages.has(mid)) {
      seenAssistantMessages.add(mid)
      handlers.onAssistantStart?.(mid)
    }
    // Checked on every update (not just the first): opencode sets the flag
    // when it creates the summarization message, but nothing guarantees the
    // first event we observe carries it.
    if (info.summary === true && !summaryFlagged.has(mid)) {
      summaryFlagged.add(mid)
      handlers.onAssistantSummary?.(mid)
    }
    if (info.error && !assistantFinished.has(mid)) {
      assistantFinished.add(mid)
      const err = info.error as { name?: string; data?: { message?: string } }
      handlers.onAssistantEnd?.(mid, {
        error: err.data?.message ?? err.name ?? "unknown error",
        finish: info.finish,
      })
      return
    }
    if (info.finish && !assistantFinished.has(mid)) {
      // A finish=tool-calls indicates a mid-turn pause. The same message will
      // receive more parts when the agent resumes, so DO NOT emit assistantEnd
      // for that. Only terminal finish reasons end the message.
      if (isTerminalFinish(info.finish)) {
        // Some providers return `finish: "stop"` while the assistant message
        // still has running tool parts — opencode's own loop-exit check
        // (packages/opencode/src/session/prompt.ts) also gates on no active
        // tool calls. Mirror that here so we don't clear the spinner before
        // the tool parts settle.
        const active = activeToolParts.get(mid)
        if (active && active.size > 0) {
          pendingFinish.set(mid, { finish: info.finish, usage: extractUsage(info) })
          return
        }
        assistantFinished.add(mid)
        handlers.onAssistantEnd?.(mid, {
          finish: info.finish,
          usage: extractUsage(info),
        })
      } else {
        reportStepUsage(mid, info)
      }
    }
  }

  // A 1.x server announces a step's end twice, with the same figures.
  function reportStepUsage(mid: string, info: unknown) {
    const usage = extractUsage(info)
    if (!usage) return
    const figures = JSON.stringify(usage)
    if (stepUsage.get(mid) === figures) return
    stepUsage.set(mid, figures)
    handlers.onAssistantUsage?.(mid, usage)
  }

  function maybeFlushPendingFinish(messageID: string) {
    if (assistantFinished.has(messageID)) return
    const active = activeToolParts.get(messageID)
    if (active && active.size > 0) return
    const pending = pendingFinish.get(messageID)
    if (!pending) return
    pendingFinish.delete(messageID)
    assistantFinished.add(messageID)
    handlers.onAssistantEnd?.(messageID, pending)
  }

  function onPartUpdated(part: any) {
    if (!part || part.sessionID !== sessionID) return
    const messageID = part.messageID as string | undefined
    if (!messageID) return
    // Server-side plugins (e.g. oh-my-opencode) rewrite the USER message's
    // text part after prompt submission, re-emitting message.part.updated for
    // a user-role message. Without this guard the unseen id below would mint
    // a phantom assistant bubble echoing the entire built prompt. opencode
    // saves the message info before its parts, so seenUserMessages is
    // populated before any part event for that message arrives.
    if (seenUserMessages.has(messageID)) return
    if (!seenAssistantMessages.has(messageID)) {
      seenAssistantMessages.add(messageID)
      handlers.onAssistantStart?.(messageID)
    }
    const partID = part.id as string | undefined
    if ((part.type === "text" || part.type === "reasoning") && typeof part.text === "string" && partID) {
      // Thinking that was under way when the panel came back is left out: a
      // 2.x server closes it only after the answer has begun (recorded from
      // 2.6.7), and written then it would land in the middle of the answer.
      if (part.type === "reasoning" && resumedMessages.has(messageID) && !partKinds.has(partID)) {
        seenLen.set(partID, part.text.length)
        return
      }
      partKinds.set(partID, part.type)
      const seen = seenLen.get(partID) ?? 0
      if (part.text.length > seen) {
        emitDelta(messageID, part.type, part.text.slice(seen))
        seenLen.set(partID, part.text.length)
      }
      return
    }
    if (part.type === "tool" && part.callID && part.tool && part.state) {
      const key = part.callID as string
      const curr = part.state.status as ToolUpdate["status"]
      // Track unfinished tool parts per message; flush a deferred
      // assistantEnd once everything settles.
      const partKey = (part.id as string | undefined) ?? key
      const isTerminal = curr === "completed" || curr === "error"
      const set = activeToolParts.get(messageID) ?? new Set<string>()
      if (isTerminal) {
        set.delete(partKey)
      } else {
        set.add(partKey)
      }
      if (set.size > 0) activeToolParts.set(messageID, set)
      else activeToolParts.delete(messageID)
      if (curr === "running" || curr === "completed" || curr === "error") {
        handlers.onTool?.(messageID, {
          callID: key,
          tool: part.tool,
          status: curr,
          title: part.state.title,
          input: part.state.input,
          metadata: part.state.metadata,
          output: part.state.output,
          error: part.state.error,
          time: callTime(part.state.time),
        })
      }
      if (isTerminal) maybeFlushPendingFinish(messageID)
      return
    }
    if (part.type === "patch" && part.hash && Array.isArray(part.files)) {
      if (seenPatches.has(part.hash)) return
      seenPatches.add(part.hash)
      handlers.onPatch?.(messageID, part.files, typeof part.diff === "string" ? part.diff : undefined)
      return
    }
    if (part.type === "file" && typeof part.filename === "string") {
      handlers.onFileRead?.(messageID, part.filename)
      return
    }
  }

  function onPartDelta(p: any) {
    if (!p || p.sessionID !== sessionID) return
    const messageID = p.messageID as string | undefined
    const partID = p.partID as string | undefined
    if (!messageID || !partID) return
    // Same user-role guard as onPartUpdated: plugin rewrites of the user
    // prompt must not stream into a phantom assistant bubble.
    if (seenUserMessages.has(messageID)) return
    if (!seenAssistantMessages.has(messageID)) {
      seenAssistantMessages.add(messageID)
      handlers.onAssistantStart?.(messageID)
    }
    // Guard `typeof p.delta === "string"` (same as onPartUpdated guards
    // part.text): a malformed/empty delta would otherwise throw on
    // `p.delta.length`, propagate out of the SSE reader loop, and tear down the
    // live subscription mid-turn.
    if (p.field !== "text" || typeof p.delta !== "string") return
    if (resumedMessages.has(messageID) && !partKinds.has(partID)) return
    // A part whose creation event this subscription never saw (it started
    // before a reload) is answer text unless its id says otherwise: the 2.x
    // translator keys spans `<msg>:<kind>:<ordinal>`.
    const kind = partKinds.get(partID) ?? (partID.includes(":reasoning:") ? "reasoning" : "text")
    emitDelta(messageID, kind, p.delta)
    seenLen.set(partID, (seenLen.get(partID) ?? 0) + p.delta.length)
  }

  function emitDelta(messageID: string, kind: "text" | "reasoning", delta: string) {
    if (kind === "reasoning") handlers.onReasoningDelta?.(messageID, delta)
    else handlers.onTextDelta(messageID, delta)
  }

  function onPermissionUpdated(p: any) {
    if (!p || !inFamily(p.sessionID)) return
    const permission = typeof p.permission === "string" ? p.permission : typeof p.type === "string" ? p.type : ""
    const pattern = p.pattern ?? p.patterns
    handlers.onPermissionNeeded?.({
      id: p.id,
      childSessionID: p.sessionID === sessionID ? undefined : p.sessionID,
      title: p.title ?? `Permission needed: ${permission || "unknown"}`,
      pattern,
      permission,
      patterns: stringList(pattern),
      always: stringList(p.always),
    })
  }

  function onPermissionResolved(p: any) {
    if (!p || !inFamily(p.sessionID)) return
    // The ask event carries a full request (keyed `id`) while the reply event
    // names the same permission `permissionID` (opencode <=1.17) or
    // `requestID` (>=1.18) — each shape carries exactly one of these keys.
    const id = p.permissionID ?? p.requestID ?? p.id
    if (!id) return
    handlers.onPermissionResolved?.(id)
  }

  function onQuestionAsked(p: any) {
    if (!p || !inFamily(p.sessionID)) return
    handlers.onQuestionAsked?.({
      id: p.id,
      sessionID: p.sessionID,
      questions: Array.isArray(p.questions) ? p.questions : [],
    })
  }

  function onQuestionResolved(p: any) {
    if (!p || !inFamily(p.sessionID)) return
    const id = p.requestID ?? p.id
    if (!id) return
    handlers.onQuestionResolved?.(id)
  }

  function onMessageRemoved(p: any) {
    if (!p || p.sessionID !== sessionID) return
    const id = p.messageID ?? p.id
    if (!id) return
    handlers.onMessageRemoved?.(id)
  }

  function onToast(p: any) {
    if (!p || typeof p.message !== "string") return
    const variant = ["info", "success", "warning", "error"].includes(p.variant) ? p.variant : "info"
    handlers.onToast?.({
      title: typeof p.title === "string" ? p.title : undefined,
      message: p.message,
      variant,
      duration: typeof p.duration === "number" ? p.duration : undefined,
    })
  }

  function onSessionError(err: any, eventSessionID?: string) {
    // session.error is global — only surface ones for our parent session
    // (child-session errors are already routed to onChildSessionEvent).
    if (eventSessionID && eventSessionID !== sessionID) return
    const msg = err?.data?.message ?? err?.name ?? "session error"
    // A 1.x server reports a prompt it refuses twice: in words, then as the
    // error it threw, class name and stack included (recorded from 1.18.30
    // and 1.19.6).
    const echo = carriesStack(msg) && Date.now() - lastSessionErrorAt < ERROR_ECHO_MS
    lastSessionErrorAt = Date.now()
    if (echo) return
    handlers.onSessionError?.(sessionErrorText(msg))
    // A prompt the server cannot start (an agent it does not know, on 1.x)
    // is refused with errors alone: no busy status before them, no idle
    // after. The error shows the prompt was dealt with, so the server is
    // asked at once whether anything runs.
    if (unheard) {
      refusalHeard = true
      askSoon()
    }
  }

  function askSoon() {
    clearWatchdog()
    if (!stopped) watchdogTimer = setTimeout(runWatchdog, REFUSED_CHECK_MS)
  }

  return {
    ready,
    abort: () => {
      stopped = true
      clearWatchdog()
      settleReady()
      controller.abort()
    },
    turnStarting: () => {
      unheard = true
      refusalHeard = false
    },
    expectTurn: () => {
      if (!unheard) return
      activityGen++
      busyTracked = true
      if (refusalHeard) askSoon()
      else armWatchdog()
    },
    addChildSession: (id: string) => {
      childSessions.add(id)
    },
    removeChildSession: (id: string) => {
      childSessions.delete(id)
    },
  }
}

function eventPayload(payload: unknown): { type?: string; properties?: any } | undefined {
  const direct = payload as { type?: string; properties?: any } | undefined
  if (direct?.type) return direct
  return (payload as { payload?: { type?: string; properties?: any } } | undefined)?.payload
}

function isTerminalFinish(finish: string): boolean {
  // Mid-turn pauses that will be followed by more parts on the same message:
  if (finish === "tool-calls") return false
  return true
}

export function extractUsage(info: any): MessageUsage | undefined {
  if (!info) return undefined
  const model =
    typeof info.providerID === "string" && typeof info.modelID === "string"
      ? `${info.providerID}/${info.modelID}`
      : undefined
  if (!model && info.cost === undefined && !info.tokens) return undefined
  return {
    model,
    providerID: typeof info.providerID === "string" ? info.providerID : undefined,
    modelID: typeof info.modelID === "string" ? info.modelID : undefined,
    cost: typeof info.cost === "number" ? info.cost : undefined,
    tokens: info.tokens
      ? {
          input: info.tokens.input ?? 0,
          output: info.tokens.output ?? 0,
          reasoning: info.tokens.reasoning ?? 0,
          cacheRead: info.tokens.cache?.read ?? 0,
          cacheWrite: info.tokens.cache?.write ?? 0,
        }
      : undefined,
  }
}
