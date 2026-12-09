import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { createV1Api } from "../../src/backend/v1"
import { createV2Api } from "../../src/backend/v2/api"
import { subscribeSession, type MessageUsage } from "../../src/chat/stream"
import type { Backend } from "../../src/server"
import { startMockOpencode } from "./mock-opencode-server"
import { startMockOpencodeV2 } from "./mock-opencode-v2-server"

// One turn of seven steps that each call a tool, then a reply, as a 1.19.6
// and a 2.4.1 server sent it. The model was the same priced stub on both, so
// both report the same figures.
const recorded = JSON.parse(readFileSync(new URL("./recorded/turn-steps.json", import.meta.url), "utf8")) as {
  v1: { sessionID: string; events: Array<{ type: string; properties: Record<string, unknown> }> }
  v2: { sessionID: string; events: Array<Record<string, unknown>> }
}

const TOOL_STEPS = [0.00512, 0.00564, 0.00616, 0.00668, 0.0072, 0.00772, 0.00824]
const REPLY = 0.00838

async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time")
    await new Promise((r) => setTimeout(r, 15))
  }
}

async function play(backend: Backend, sessionID: string, awaitClient: () => Promise<void>, push: () => void) {
  const steps: Array<{ id: string; usage: MessageUsage }> = []
  const ends: Array<{ id: string; usage?: MessageUsage }> = []
  const subscription = subscribeSession(
    backend,
    sessionID,
    {
      onTextDelta: () => {},
      onAssistantUsage: (id, usage) => steps.push({ id, usage }),
      onAssistantEnd: (id, payload) => ends.push({ id, usage: payload.usage }),
    },
    { watchdogMs: 10_000 },
  )
  await subscription.ready
  await awaitClient()
  push()
  await until(() => ends.length === 1)
  subscription.abort()
  return { steps, ends }
}

function expectEveryStep({ steps, ends }: Awaited<ReturnType<typeof play>>) {
  // Once a step, though a 1.x server announces each step's end twice.
  expect(steps.map((step) => step.usage.cost)).toEqual(TOOL_STEPS)
  expect(new Set(steps.map((step) => step.id)).size).toBe(TOOL_STEPS.length)
  expect(steps[0]!.usage.tokens).toEqual({ input: 2140, output: 84, reasoning: 0, cacheRead: 0, cacheWrite: 0 })
  expect(ends.map((end) => end.usage?.cost)).toEqual([REPLY])
  expect(steps.some((step) => step.id === ends[0]!.id)).toBe(false)
}

describe("what each step of a turn used (#827)", () => {
  it("is reported for the steps that go on to run tools, on a 1.x server", async () => {
    const server = await startMockOpencode()
    try {
      const backend = { url: server.url, api: createV1Api(server.url, "/ws"), directory: "/ws" } as Backend
      const seen = await play(backend, recorded.v1.sessionID, server.awaitClient, () => {
        for (const event of recorded.v1.events) server.push({ type: event.type, ...event.properties })
      })
      expectEveryStep(seen)
    } finally {
      await server.close()
    }
  })

  it("is reported for the steps that go on to run tools, on a 2.x server", async () => {
    const server = await startMockOpencodeV2()
    try {
      const backend = { url: server.url, api: createV2Api({ url: server.url, directory: "/ws", password: server.password }), directory: "/ws" } as Backend
      const seen = await play(backend, recorded.v2.sessionID, server.awaitClient, () => {
        for (const event of recorded.v2.events) server.push(event)
      })
      expectEveryStep(seen)
    } finally {
      await server.close()
    }
  })
})
