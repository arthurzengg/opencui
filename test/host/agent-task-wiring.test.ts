import { describe, it, expect } from "vitest"
import { SUBAGENT_TOOLS, taskTitleFromUpdate, summarizeAgentTasks } from "../../src/agents/summary"
import { AGENT_TOOLS } from "../../webview/src/agent-row"
import type { ToolUpdate } from "../../src/chat/stream"
import type { AgentTask } from "../../src/agents/task-store"

function makeUpdate(overrides: Partial<ToolUpdate> = {}): ToolUpdate {
  return {
    callID: "c1",
    tool: "task",
    status: "running",
    ...overrides,
  }
}

describe("taskTitleFromUpdate", () => {
  it("prefers input.description when it is a non-empty string", () => {
    expect(
      taskTitleFromUpdate(makeUpdate({ input: { description: "Fix TS errors" } })),
    ).toBe("Fix TS errors")
  })

  it("falls back to update.title when description is missing", () => {
    expect(taskTitleFromUpdate(makeUpdate({ title: "Hephaestus run" }))).toBe("Hephaestus run")
  })

  it("uses 'Background agent' as the last-resort title", () => {
    expect(taskTitleFromUpdate(makeUpdate({}))).toBe("Background agent")
  })

  it("ignores non-string description fields", () => {
    expect(taskTitleFromUpdate(makeUpdate({ input: { description: 5 } }))).toBe("Background agent")
  })

  it("trims whitespace-only descriptions", () => {
    expect(
      taskTitleFromUpdate(makeUpdate({ input: { description: "   " }, title: "Fallback" })),
    ).toBe("Fallback")
  })
})

function task(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "subagent:s:call",
    conversationID: "c",
    sessionID: "s",
    title: "Explore",
    status: "running",
    startedAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

describe("summarizeAgentTasks", () => {
  it("returns zeros for an empty list", () => {
    expect(summarizeAgentTasks([])).toEqual({
      running: 0,
      waiting: 0,
      error: 0,
      total: 0,
      tasks: [],
    })
  })

  it("counts running / waiting / error states", () => {
    const result = summarizeAgentTasks([
      task({ id: "a", status: "running" }),
      task({ id: "b", status: "running" }),
      task({ id: "c", status: "waiting" }),
      task({ id: "d", status: "error" }),
    ])
    expect(result.running).toBe(2)
    expect(result.waiting).toBe(1)
    expect(result.error).toBe(1)
    expect(result.total).toBe(4)
    expect(result.tasks.map((t) => t.id).sort()).toEqual(["a", "b", "c", "d"])
  })

  it("keeps total === tasks.length and total === running + waiting + error", () => {
    // The counts describe exactly the rows sent: settled tasks are in neither.
    const result = summarizeAgentTasks([
      task({ id: "a", status: "running" }),
      task({ id: "b", status: "waiting" }),
      task({ id: "c", status: "error" }),
      task({ id: "d", status: "completed" }),
      task({ id: "e", status: "cancelled" }),
    ])
    expect(result.total).toBe(result.tasks.length)
    expect(result.total).toBe(result.running + result.waiting + result.error)
  })

  // The webview draws a subagent's call as an agent row, the host tracks it
  // as a task: both must agree on which calls those are (#796).
  it("names the same dispatch calls as the webview", () => {
    expect([...AGENT_TOOLS].sort()).toEqual([...SUBAGENT_TOOLS].sort())
  })

  // The trace finds a subagent's row by the call that started it (#796).
  it("sends the call that started a subagent", () => {
    const result = summarizeAgentTasks([
      task({ id: "subagent:child:ses_c1", callID: "call_task", subagent: "explore" }),
    ])
    expect(result.tasks.map((t) => t.callID)).toEqual(["call_task"])
  })

  it("drops cancelled tasks (user-initiated aborts) and completed tasks", () => {
    const result = summarizeAgentTasks([
      task({ id: "a", status: "cancelled" }),
      task({ id: "b", status: "completed" }),
      task({ id: "c", status: "running" }),
    ])
    expect(result.tasks.map((t) => t.id)).toEqual(["c"])
  })

  it("filters by conversationID when provided", () => {
    const result = summarizeAgentTasks(
      [
        task({ id: "x", conversationID: "convA", status: "running" }),
        task({ id: "y", conversationID: "convB", status: "running" }),
        task({ id: "z", conversationID: "convA", status: "error" }),
      ],
      "convA",
    )
    expect(result.running).toBe(1)
    expect(result.error).toBe(1)
    expect(result.total).toBe(2)
    expect(result.tasks.map((t) => t.id)).toEqual(["x", "z"])
  })

  it("orders tasks by startedAt ascending", () => {
    const result = summarizeAgentTasks([
      task({ id: "sub-late", status: "running", startedAt: 3000 }),
      task({ id: "sub-early", status: "running", startedAt: 2000 }),
    ])
    expect(result.tasks.map((t) => t.id)).toEqual(["sub-early", "sub-late"])
  })

  it("strips host-only fields and keeps only the wire shape", () => {
    const result = summarizeAgentTasks([
      task({
        id: "a",
        title: "Refactor",
        status: "running",
        startedAt: 1000,
        updatedAt: 1500,
        error: undefined,
      }),
    ])
    expect(result.tasks[0]).toEqual({
      id: "a",
      title: "Refactor",
      status: "running",
      error: undefined,
      startedAt: 1000,
      updatedAt: 1500,
      subagent: undefined,
      category: undefined,
      model: undefined,
    })
  })

  it("passes through subagent/category/model", () => {
    const result = summarizeAgentTasks([
      task({
        id: "subagent:child:ses_x",
        sessionID: "s",
        callID: "c1",
        childSessionID: "ses_x",
        subagent: "explore",
        category: "deep",
        model: { providerID: "github-copilot", modelID: "claude-opus-4.5" },
        runInBackground: true,
        status: "running",
      }),
    ])
    const subRow = result.tasks[0]!
    expect(subRow.subagent).toBe("explore")
    expect(subRow.category).toBe("deep")
    expect(subRow.model).toEqual({ providerID: "github-copilot", modelID: "claude-opus-4.5" })
  })
})
