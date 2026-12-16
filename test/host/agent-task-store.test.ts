import { describe, it, expect, beforeEach, vi } from "vitest"
import {
  AGENT_TASKS_KEY,
  AgentTaskStore,
  classifyTerminal,
  subagentTaskID,
  subagentTaskIDByChildSession,
  type AgentTask,
  type Memento,
} from "../../src/agents/task-store"

class FakeMemento implements Memento {
  private store: Record<string, unknown> = {}

  setSeed(key: string, value: unknown) {
    this.store[key] = JSON.parse(JSON.stringify(value))
  }

  get<T>(key: string): T | undefined
  get<T>(key: string, defaultValue: T): T
  get<T>(key: string, defaultValue?: T): T | undefined {
    const value = this.store[key]
    if (value === undefined) return defaultValue
    return value as T
  }

  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      delete this.store[key]
      return
    }
    this.store[key] = JSON.parse(JSON.stringify(value))
  }

  snapshot(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(this.store))
  }
}

function fixedTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "subagent:sess:c0",
    conversationID: "conv",
    sessionID: "sess",
    title: "Explore",
    status: "running",
    startedAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

describe("AgentTaskStore", () => {
  let memento: FakeMemento

  beforeEach(() => {
    memento = new FakeMemento()
  })

  it("loads tasks from workspace state on construction", () => {
    const seed = [fixedTask(), fixedTask({ id: "subagent:sess:c1", callID: "c1" })]
    memento.setSeed(AGENT_TASKS_KEY, seed)
    const store = new AgentTaskStore(memento)
    expect(store.list().map((t) => t.id)).toEqual([
      "subagent:sess:c0",
      "subagent:sess:c1",
    ])
  })

  it("drops malformed entries while loading", () => {
    memento.setSeed(AGENT_TASKS_KEY, [
      fixedTask(),
      { id: 5, status: "running" },
      null,
      "garbage",
      { ...fixedTask({ id: "bogus" }), status: "bogus" },
    ])
    const store = new AgentTaskStore(memento)
    expect(store.list().map((t) => t.id)).toEqual(["subagent:sess:c0"])
  })

  // Up to 2.1.2 every prompt saved a row for the main agent, and every row
  // said which kind it was.
  it("drops the main agent's rows an earlier version saved", () => {
    memento.setSeed(AGENT_TASKS_KEY, [
      { ...fixedTask({ id: "main:conv:sess:turn-1", status: "error", error: "boom" }), kind: "main" },
      { ...fixedTask({ id: "subagent:child:ses_x", status: "completed" }), kind: "subagent" },
    ])
    const store = new AgentTaskStore(memento)
    expect(store.list().map((t) => t.id)).toEqual(["subagent:child:ses_x"])
    expect(store.list()[0]).not.toHaveProperty("kind")
  })

  it("settles active rows to cancelled at construction — no turn survives the extension host", async () => {
    memento.setSeed(AGENT_TASKS_KEY, [
      fixedTask({ id: "m1", status: "running" }),
      fixedTask({ id: "m2", status: "waiting", sessionID: "s2" }),
      fixedTask({ id: "m3", status: "completed", sessionID: "s3", updatedAt: 2000 }),
      fixedTask({ id: "m4", status: "error", error: "boom", sessionID: "s4", updatedAt: 2000 }),
    ])
    const store = new AgentTaskStore(memento)
    expect(store.get("m1")!.status).toBe("cancelled")
    expect(store.get("m2")!.status).toBe("cancelled")
    expect(store.get("m1")!.updatedAt).toBeGreaterThan(1000)
    // Terminal rows keep their status: error stays visible until the next
    // turn's clearErrored, and settled rows keep their frozen endedAt.
    expect(store.get("m3")!.status).toBe("completed")
    expect(store.get("m3")!.updatedAt).toBe(2000)
    expect(store.get("m4")!.status).toBe("error")
    expect(store.get("m4")!.error).toBe("boom")
    expect(store.hasRunning()).toBe(false)
    // The settlement persists so an early host exit can't resurrect them.
    await new Promise((r) => setTimeout(r, 0))
    const persisted = memento.get<AgentTask[]>(AGENT_TASKS_KEY)!
    expect(persisted.find((t) => t.id === "m1")!.status).toBe("cancelled")
    expect(persisted.find((t) => t.id === "m2")!.status).toBe("cancelled")
  })

  it("performs no write at construction when no loaded row is active", async () => {
    memento.setSeed(AGENT_TASKS_KEY, [
      fixedTask({ id: "m1", status: "completed", updatedAt: 2000 }),
      fixedTask({ id: "m2", status: "cancelled", sessionID: "s2", updatedAt: 3000 }),
    ])
    const spy = vi.spyOn(memento, "update")
    const store = new AgentTaskStore(memento)
    await new Promise((r) => setTimeout(r, 0))
    expect(spy).not.toHaveBeenCalled()
    expect(store.list()).toHaveLength(2)
  })

  it("upsert is idempotent for an unchanged task", async () => {
    const store = new AgentTaskStore(memento)
    let fires = 0
    store.onDidChange(() => (fires += 1))
    const task = fixedTask()
    await store.upsert(task)
    await store.upsert({ ...task })
    expect(fires).toBe(1)
    expect(store.list()).toHaveLength(1)
  })

  it("drops a write whose only change is updatedAt (no persist, no emit)", async () => {
    const store = new AgentTaskStore(memento)
    await store.upsert(fixedTask({ updatedAt: 1000 }))
    let fires = 0
    store.onDidChange(() => (fires += 1))
    await store.update("subagent:sess:c0", { updatedAt: 2000 })
    await store.upsert(fixedTask({ updatedAt: 3000 }))
    expect(fires).toBe(0)
    expect(store.get("subagent:sess:c0")!.updatedAt).toBe(1000)
    const persisted = memento.get<AgentTask[]>(AGENT_TASKS_KEY)
    expect(persisted?.[0]?.updatedAt).toBe(1000)
  })

  it("upsert preserves startedAt across mutations", async () => {
    const store = new AgentTaskStore(memento)
    await store.upsert(fixedTask({ startedAt: 1000, updatedAt: 1000 }))
    await store.upsert(fixedTask({ startedAt: 9999, updatedAt: 2000, status: "completed" }))
    const task = store.get("subagent:sess:c0")!
    expect(task.startedAt).toBe(1000)
    expect(task.status).toBe("completed")
    expect(task.updatedAt).toBe(2000)
  })

  it("running → completed updates status and persists", async () => {
    const store = new AgentTaskStore(memento)
    await store.upsert(fixedTask())
    await store.update("subagent:sess:c0", { status: "completed", updatedAt: 2000 })
    expect(store.get("subagent:sess:c0")!.status).toBe("completed")
    const persisted = memento.get<AgentTask[]>(AGENT_TASKS_KEY)
    expect(persisted?.[0]?.status).toBe("completed")
  })

  it("once terminal, upsert cannot resurrect to running", async () => {
    const store = new AgentTaskStore(memento)
    await store.upsert(fixedTask({ status: "completed", updatedAt: 2000 }))
    let fires = 0
    store.onDidChange(() => (fires += 1))
    await store.upsert(fixedTask({ status: "running", updatedAt: 3000 }))
    expect(fires).toBe(0)
    expect(store.get("subagent:sess:c0")!.status).toBe("completed")
  })

  it("once cancelled, update cannot flip to error (preserves user-initiated Stop)", async () => {
    // Regression: a stray child `session.error` arriving after the user
    // aborted would have flipped the row from `cancelled` to `error`,
    // overriding the user's explicit Stop.
    const store = new AgentTaskStore(memento)
    await store.upsert(fixedTask({ status: "cancelled", updatedAt: 2000 }))
    let fires = 0
    store.onDidChange(() => (fires += 1))
    await store.update("subagent:sess:c0", { status: "error", error: "rate limit", updatedAt: 3000 })
    expect(fires).toBe(0)
    expect(store.get("subagent:sess:c0")!.status).toBe("cancelled")
    expect(store.get("subagent:sess:c0")!.error).toBeUndefined()
  })

  it("rejects every other terminal→other-terminal status flip", async () => {
    const store = new AgentTaskStore(memento)
    await store.upsert(fixedTask({ id: "a", status: "completed", updatedAt: 1000 }))
    await store.upsert(fixedTask({ id: "b", status: "error", updatedAt: 1000 }))
    await store.update("a", { status: "cancelled", updatedAt: 2000 })
    await store.update("a", { status: "error", error: "x", updatedAt: 2000 })
    await store.update("b", { status: "cancelled", updatedAt: 2000 })
    await store.update("b", { status: "completed", updatedAt: 2000 })
    expect(store.get("a")!.status).toBe("completed")
    expect(store.get("b")!.status).toBe("error")
  })

  it("allows metadata refresh on terminal rows when the patch omits status", async () => {
    // The strict guard only freezes `status` — other fields (model
    // backfill, error message refresh on same status) still apply so
    // late `assistantEnd` events can enrich settled rows.
    const store = new AgentTaskStore(memento)
    await store.upsert(
      fixedTask({
        id: "sub",
        status: "completed",
        startedAt: 1000,
        updatedAt: 2000,
      }),
    )
    await store.update("sub", {
      model: { providerID: "github-copilot", modelID: "claude-opus-4.5" },
      updatedAt: 3000,
    })
    expect(store.get("sub")!.status).toBe("completed")
    expect(store.get("sub")!.model).toEqual({
      providerID: "github-copilot",
      modelID: "claude-opus-4.5",
    })
  })

  it("update is a no-op for unknown ids", async () => {
    const store = new AgentTaskStore(memento)
    let fires = 0
    store.onDidChange(() => (fires += 1))
    await store.update("missing", { status: "completed" })
    expect(fires).toBe(0)
  })

  it("clearForConversation drops every task — live or historical — for that conversation only", async () => {
    const store = new AgentTaskStore(memento)
    await store.upsert(fixedTask({ id: "subagent:s1:c0", conversationID: "c1", sessionID: "s1", status: "running" }))
    await store.upsert(
      fixedTask({
        id: "subagent:c1:done",
        conversationID: "c1",
        sessionID: "s1",
        callID: "x",
        status: "completed",
      }),
    )
    await store.upsert(fixedTask({ id: "subagent:s2:c0", conversationID: "c2", sessionID: "s2", status: "running" }))
    await store.clearForConversation("c1")
    expect(store.list().map((t) => t.id)).toEqual(["subagent:s2:c0"])
  })

  it("clearCompleted drops completed/cancelled but keeps running/error", async () => {
    const store = new AgentTaskStore(memento)
    await store.upsert(fixedTask({ id: "a", status: "running" }))
    await store.upsert(fixedTask({ id: "b", status: "completed" }))
    await store.upsert(fixedTask({ id: "c", status: "cancelled" }))
    await store.upsert(fixedTask({ id: "d", status: "error" }))
    await store.clearCompleted()
    expect(store.list().map((t) => t.id).sort()).toEqual(["a", "d"])
  })

  it("cancelSessionTasks settles every active task for the session (used by user-initiated abort)", async () => {
    const store = new AgentTaskStore(memento)
    await store.upsert(fixedTask({ id: "subagent:s1:c0", sessionID: "s1", status: "running" }))
    await store.upsert(
      fixedTask({ id: "subagent:s1:c1", sessionID: "s1", callID: "c1", status: "running" }),
    )
    await store.upsert(fixedTask({ id: "subagent:s2:c0", sessionID: "s2", status: "running" }))
    await store.cancelSessionTasks("s1", 5000)
    expect(store.get("subagent:s1:c0")!.status).toBe("cancelled")
    expect(store.get("subagent:s1:c1")!.status).toBe("cancelled")
    expect(store.get("subagent:s2:c0")!.status).toBe("running")
  })

  it("fires onDidChange exactly once per mutation", async () => {
    const store = new AgentTaskStore(memento)
    const snapshots: AgentTask[][] = []
    store.onDidChange((tasks) => snapshots.push(tasks))
    await store.upsert(fixedTask())
    await store.update("subagent:sess:c0", { status: "completed", updatedAt: 2000 })
    expect(snapshots).toHaveLength(2)
    expect(snapshots[0]!.length).toBe(1)
    expect(snapshots[1]!.length).toBe(1)
    expect(snapshots[1]![0]!.status).toBe("completed")
  })

  it("exposes stable id helpers", () => {
    expect(subagentTaskID("s", "call-1")).toBe("subagent:s:call-1")
    expect(subagentTaskIDByChildSession("ses_child_1")).toBe("subagent:child:ses_child_1")
  })

  it("getByChildSession looks up a subagent by its child opencode sessionID", async () => {
    const store = new AgentTaskStore(memento)
    await store.upsert(
      fixedTask({
        id: subagentTaskIDByChildSession("ses_child_42"),
        sessionID: "ses_parent",
        callID: "c1",
        childSessionID: "ses_child_42",
      }),
    )
    const found = store.getByChildSession("ses_child_42")
    expect(found?.id).toBe("subagent:child:ses_child_42")
    expect(store.getByChildSession("ses_missing")).toBeUndefined()
  })

  it("activeSubagentsForSession scopes by parent session and active status", async () => {
    const store = new AgentTaskStore(memento)
    await store.upsert(
      fixedTask({
        id: "subagent:child:a",
        sessionID: "s1",
        childSessionID: "a",
        status: "running",
      }),
    )
    await store.upsert(
      fixedTask({
        id: "subagent:child:b",
        sessionID: "s1",
        childSessionID: "b",
        status: "completed",
      }),
    )
    await store.upsert(
      fixedTask({
        id: "subagent:child:c",
        sessionID: "s2",
        childSessionID: "c",
        status: "running",
      }),
    )
    const active = store.activeSubagentsForSession("s1")
    expect(active.map((t) => t.id)).toEqual(["subagent:child:a"])
    expect(store.hasActiveSubagentsForSession("s1")).toBe(true)
    expect(store.hasActiveSubagentsForSession("s_unknown")).toBe(false)
  })

  it("round-trips the new metadata fields (childSessionID, model, subagent, category, runInBackground)", async () => {
    const seed: AgentTask = {
      ...fixedTask({
        id: "subagent:child:ses_x",
        callID: "c1",
        sessionID: "ses_parent",
      }),
      childSessionID: "ses_x",
      backgroundTaskID: "bg_42",
      subagent: "explore",
      category: "deep",
      model: { providerID: "github-copilot", modelID: "claude-opus-4.5" },
      runInBackground: true,
    }
    memento.setSeed(AGENT_TASKS_KEY, [seed])
    const store = new AgentTaskStore(memento)
    const got = store.get("subagent:child:ses_x")!
    expect(got.childSessionID).toBe("ses_x")
    expect(got.backgroundTaskID).toBe("bg_42")
    expect(got.subagent).toBe("explore")
    expect(got.category).toBe("deep")
    expect(got.model).toEqual({ providerID: "github-copilot", modelID: "claude-opus-4.5" })
    expect(got.runInBackground).toBe(true)
  })

  it("hasActive / hasRunning distinguish running vs error", async () => {
    const store = new AgentTaskStore(memento)
    expect(store.hasActive()).toBe(false)
    expect(store.hasRunning()).toBe(false)
    await store.upsert(fixedTask({ id: "a", status: "error" }))
    expect(store.hasActive()).toBe(true)
    expect(store.hasRunning()).toBe(false)
    await store.upsert(fixedTask({ id: "b", status: "running" }))
    expect(store.hasRunning()).toBe(true)
  })
})

describe("classifyTerminal", () => {
  it("maps the literal 'Aborted' message to cancelled with no error string", () => {
    expect(classifyTerminal("Aborted")).toEqual({ status: "cancelled" })
  })

  it("matches case-insensitively and tolerates surrounding whitespace", () => {
    expect(classifyTerminal("aborted")).toEqual({ status: "cancelled" })
    expect(classifyTerminal("ABORTED")).toEqual({ status: "cancelled" })
    expect(classifyTerminal("  Aborted  ")).toEqual({ status: "cancelled" })
  })

  it("keeps real failure messages as error and preserves the message", () => {
    expect(classifyTerminal("rate limit exceeded")).toEqual({
      status: "error",
      error: "rate limit exceeded",
    })
    expect(classifyTerminal("Aborted: rate limit")).toEqual({
      status: "error",
      error: "Aborted: rate limit",
    })
  })

  it("treats an undefined message as error with no body", () => {
    expect(classifyTerminal(undefined)).toEqual({ status: "error", error: undefined })
  })
})

describe("AgentTaskStore.clearErrored", () => {
  let memento: FakeMemento
  beforeEach(() => {
    memento = new FakeMemento()
  })

  it("removes only the conversation's errored rows", async () => {
    const store = new AgentTaskStore(memento)
    await store.upsert(fixedTask({ id: "m1", status: "error", error: "boom" }))
    await store.upsert(fixedTask({ id: "s1", status: "error", error: "boom" }))
    await store.upsert(fixedTask({ id: "m2", status: "running" }))
    await store.upsert(fixedTask({ id: "m3", status: "completed" }))
    await store.upsert(fixedTask({ id: "other", conversationID: "conv2", status: "error", error: "x" }))

    await store.clearErrored("conv")

    const ids = store.list().map((t) => t.id).sort()
    expect(ids).toEqual(["m2", "m3", "other"])
  })

  it("is a no-op (no persist, no emit) when nothing is errored", async () => {
    const store = new AgentTaskStore(memento)
    await store.upsert(fixedTask({ id: "m2", status: "running" }))
    let fires = 0
    store.onDidChange(() => (fires += 1))
    await store.clearErrored("conv")
    expect(fires).toBe(0)
    expect(store.list()).toHaveLength(1)
  })
})
