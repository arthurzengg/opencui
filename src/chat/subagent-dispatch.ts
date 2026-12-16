import { log } from "../output"
import { AgentTaskStore } from "../agents/task-store"
import { SubagentTracker } from "../agents/subagent-tracker"
import type { ToolUpdate } from "./stream"

/**
 * Bridges SSE tool events into the SubagentTracker and mirrors the turn's
 * state onto the open session's subagent rows. ChatView still owns
 * `messageMap` / `messages` (deeply woven through the reducer and
 * stream handlers) and continues to handle webview-id minting +
 * subagent-block placement directly — those touch state that crosses
 * many other subsystems, so extracting them would just trade
 * callbacks-in for callbacks-out.
 */
export class SubagentDispatch {
  private tracker?: SubagentTracker

  constructor(
    private deps: {
      taskStore?: AgentTaskStore
      getSessionID: () => string | undefined
      getActiveConversationID: () => string
      collapseToGraceIfSettled: () => void
    },
  ) {}

  /**
   * ChatView constructs the SubagentTracker lazily inside
   * `attachSubscription` (the SSE subscription's `addChildSession` /
   * `removeChildSession` are the wiring it depends on). Pass it through
   * here once it exists so the dispatcher's tool forwarding picks it up.
   */
  setTracker(tracker: SubagentTracker | undefined): void {
    this.tracker = tracker
  }

  activeSubagentCount(): number {
    const sessionID = this.deps.getSessionID()
    if (!this.deps.taskStore || !sessionID) return 0
    // Resumed (task_id-reuse) children have terminal store rows but are
    // genuinely working again — the tracker holds them in memory only.
    const resumed = this.tracker?.resumedActiveCount() ?? 0
    return this.deps.taskStore.activeSubagentsForSession(sessionID).length + resumed
  }

  /**
   * Bridge from the SSE `onTool` callback to the SubagentTracker. The
   * tracker is the single source of truth for subagent records. When a
   * subagent settles while a continuation defer is open, ask
   * continuationState to collapse to the short post-settle grace window so
   * the UI doesn't sit at "Continuing…" forever waiting on a follow-up that
   * never comes.
   *
   * Tracked tools live in `SubagentTracker.isSubagentDispatchTool()` —
   * see the omo source notes there.
   */
  async forwardTool(update: ToolUpdate, messageID: string | undefined): Promise<void> {
    if (!this.tracker) return
    if (!SubagentTracker.isSubagentDispatchTool(update.tool)) return
    log(`[agents-status] tool event tool=${update.tool} status=${update.status} callID=${update.callID}`)
    await this.tracker.handleToolUpdate(update, messageID)
    this.deps.collapseToGraceIfSettled()
  }

  /**
   * A failed subagent's row stays on the wire until the next turn starts.
   * It is removed, not rewritten: `error` is terminal, and the store keeps
   * a terminal status as it is.
   */
  async clearFailedRows(): Promise<void> {
    await this.deps.taskStore?.clearErrored(this.deps.getActiveConversationID())
  }

  /**
   * Flip the open session's subagent rows between `running` and `waiting`:
   * the ones whose session has a request open wait, and the rest go back to
   * running. A settled row keeps its terminal status.
   */
  async setSubagentsWaiting(childSessionIDs: ReadonlySet<string>): Promise<void> {
    const store = this.deps.taskStore
    const sessionID = this.deps.getSessionID()
    if (!store || !sessionID) return
    for (const task of store.activeSubagentsForSession(sessionID)) {
      const waiting = !!task.childSessionID && childSessionIDs.has(task.childSessionID)
      if (waiting === (task.status === "waiting")) continue
      await store.update(task.id, { status: waiting ? "waiting" : "running", updatedAt: Date.now() })
    }
  }
}
