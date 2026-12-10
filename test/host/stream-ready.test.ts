import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createV1Api } from "../../src/backend/v1"
import { subscribeSession, type StreamHandlers, type Subscription } from "../../src/chat/stream"
import type { Backend } from "../../src/server"
import { startMockOpencode, type MockOpencodeServer } from "./mock-opencode-server"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time")
    await sleep(15)
  }
}

let server: MockOpencodeServer
let subscription: Subscription | undefined

function subscribe(sessionID: string, handlers: Partial<StreamHandlers> = {}, waits: { readyWaitMs?: number; watchdogMs?: number } = {}) {
  const backend = { url: server.url, api: createV1Api(server.url, "/ws"), directory: "/ws" } as Backend
  subscription = subscribeSession(backend, sessionID, { onTextDelta: () => {}, ...handlers }, { watchdogMs: 10_000, ...waits })
  let ready = false
  void subscription.ready.then(() => (ready = true))
  return { isReady: () => ready }
}

beforeEach(async () => {
  server = await startMockOpencode()
})

afterEach(async () => {
  subscription?.abort()
  subscription = undefined
  await server.close()
})

describe("when a session's event stream is ready (#831)", () => {
  it("is once the server has opened it, not when it was asked for", async () => {
    server.holdStreams()
    const { isReady } = subscribe("ses_test")
    await sleep(120)
    expect(isReady()).toBe(false)

    server.releaseStreams()
    await until(isReady, 500)
  })

  it("stops waiting for a server that does not open it", async () => {
    server.holdStreams()
    const { isReady } = subscribe("ses_test", {}, { readyWaitMs: 60 })
    await until(isReady, 1000)
  })

  it("lets go of whoever waits when the subscription is dropped first", async () => {
    server.holdStreams()
    const { isReady } = subscribe("ses_test")
    subscription!.abort()
    await until(isReady, 1000)
  })
})
