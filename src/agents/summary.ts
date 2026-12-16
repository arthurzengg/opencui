import type { ToolUpdate } from "../chat/stream"
import type { AgentsStatusInfo, AgentsTaskInfo } from "../protocol"
import {
  ATTENTION_STATUSES,
  isAttentionStatus,
  type AgentTask,
  type AttentionStatus,
} from "./task-store"

/**
 * Tool names that represent dispatching a subagent. Mirrors
 * `TASK_TOOLS` + `TARGET_TOOLS2` from oh-my-opencode's source plus the
 * omo background-task and delegate-task families:
 *   - `task` / `Task` / `task_tool` — opencode's built-in task tool (and
 *     omo's `delegateTask` which is registered under the name `task`).
 *   - `delegate_task` — defensive: if a future omo version re-registers
 *     this with its lowercase name we still catch it.
 *   - `call_omo_agent` — omo's parallel subagent dispatcher used by the
 *     deep-agent stack (Hephaestus / Sisyphus / Prometheus).
 *   - `background_task` — omo's pure background dispatcher, used by
 *     Hephaestus prompts for fire-and-forget worker tasks.
 *   - `subagent` — opencode 2.x's built-in delegation tool; 2.0 renamed
 *     `task`, and its `subagent_type` input became `agent`.
 * `SubagentTracker.isSubagentDispatchTool` consults this same set.
 */
export const SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  "task",
  "Task",
  "task_tool",
  "delegate_task",
  "call_omo_agent",
  "background_task",
  "subagent",
])

export function isSubagentTool(toolName: string): boolean {
  return SUBAGENT_TOOLS.has(toolName)
}

export function summarizeAgentTasks(
  tasks: AgentTask[],
  conversationID?: string,
): AgentsStatusInfo {
  const scoped = conversationID
    ? tasks.filter((task) => task.conversationID === conversationID)
    : tasks

  // Only currently-active work goes on the wire: subagents whose status is
  // in ATTENTION_STATUSES. `completed` and `cancelled` rows are dropped, so
  // the webview reads "what's happening right now," not a per-chat history.
  const counts: Record<AttentionStatus, number> = Object.fromEntries(
    ATTENTION_STATUSES.map((status) => [status, 0]),
  ) as Record<AttentionStatus, number>
  const items: AgentsTaskInfo[] = []
  for (const task of scoped) {
    if (!isAttentionStatus(task.status)) continue
    counts[task.status] += 1
    items.push({
      id: task.id,
      callID: task.callID,
      title: task.title,
      status: task.status,
      error: task.error,
      startedAt: task.startedAt,
      updatedAt: task.updatedAt,
      subagent: task.subagent,
      category: task.category,
      model: task.model,
    })
  }
  items.sort((a, b) => a.startedAt - b.startedAt)
  return {
    running: counts.running,
    waiting: counts.waiting,
    error: counts.error,
    total: counts.running + counts.waiting + counts.error,
    tasks: items,
  }
}

export function taskTitleFromUpdate(update: ToolUpdate): string {
  const input = update.input
  if (input && typeof input === "object") {
    const description = (input as Record<string, unknown>).description
    if (typeof description === "string" && description.trim()) return description.trim()
  }
  if (update.title && update.title.trim()) return update.title.trim()
  return "Background agent"
}
