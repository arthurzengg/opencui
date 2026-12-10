import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createV1Api } from "../../src/backend/v1"
import { subscribeSession, type StreamHandlers, type Subscription } from "../../src/chat/stream"
import type { Backend } from "../../src/server"
import { startMockOpencode, type MockOpencodeServer } from "./mock-opencode-server"

// A prompt naming a model the server does not list, and one naming an agent
// it does not have, as a 1.19.6 server answered them.
type Refusal = { sessionID: string; events: Array<{ type: string; properties: Record<string, unknown> }> }
const recorded = JSON.parse(readFileSync(new URL("./recorded/refused-prompt.json", import.meta.url), "utf8")) as {
  v1: { model: Refusal; agent: Refusal }
}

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

describe("a prompt the server refuses at once (#831)", () => {
  async function play(refusal: Refusal) {
    const errors: string[] = []
    let idles = 0
    const { isReady } = subscribe(refusal.sessionID, { onSessionError: (message) => errors.push(message), onSessionIdle: () => idles++ })
    await until(isReady)
    for (const event of refusal.events) server.push({ type: event.type, ...event.properties })
    await until(() => errors.length > 0)
    await sleep(80)
    return { errors, idles }
  }

  // The server says it twice: in words, then as the error it threw.
  it("is reported once, in the server's words, and the turn's end with it", async () => {
    const { errors, idles } = await play(recorded.v1.model)
    expect(errors).toEqual(["Model not found: openai/gpt-5.5. Did you mean: gpt-5.5, gpt-5.5-pro, gpt-5.5-fast?"])
    expect(idles).toBeGreaterThan(0)
  })

  it("is reported by its first line when only the thrown error comes", async () => {
    const thrown = recorded.v1.model.events.filter((event) => event.type === "session.error")[1]!
    const { errors } = await play({ sessionID: recorded.v1.model.sessionID, events: [thrown] })
    expect(errors).toEqual(["Model not found: openai/gpt-5.5. Did you mean: gpt-5.5, gpt-5.5-pro, gpt-5.5-fast?"])
  })

  it("is reported once when the server sends errors and no end of the turn", async () => {
    const { errors, idles } = await play(recorded.v1.agent)
    expect(errors).toEqual(['Agent not found: "Nope". Available agents: build, explore, general, plan'])
    expect(idles).toBe(0)
  })
})

describe("a turn the session shows no sign of (#831)", () => {
  const UNHEARD = "opencode reported nothing for this prompt and is not running it. Check the selected model and agent, then send again."

  // A 1.x server's answer to an agent it does not know: errors, and no idle.
  const refusal = 'Agent not found: "Nope". Available agents: build, explore, general, plan'
  const refuse = () => {
    for (const event of recorded.v1.agent.events) server.push({ type: event.type, ...event.properties })
  }

  // The prompt is about to go out; `expectTurn()` says it was accepted.
  async function starting(sessionID = "ses_test", watchdogMs?: number) {
    const heard: string[] = []
    const { isReady } = subscribe(sessionID, { onSessionError: (message) => heard.push(message), onSessionIdle: () => heard.push("idle") }, { watchdogMs })
    await until(isReady)
    subscription!.turnStarting()
    return heard
  }

  it("is ended once the session has been silent as long as a turn gone quiet, with word that nothing was heard", async () => {
    const heard = await starting("ses_test", 60)
    subscription!.expectTurn()
    await until(() => heard.length > 0)
    await sleep(120)
    expect(heard).toEqual([UNHEARD, "idle"])
    expect(server.statusPollCount()).toBe(1)
  })

  it("is left to run when the server says it does", async () => {
    server.setSessionStatus("ses_test", { type: "busy" })
    const heard = await starting("ses_test", 60)
    subscription!.expectTurn()
    await until(() => server.statusPollCount() > 0)
    await sleep(60)
    expect(heard).toEqual([])

    // What ends it later is an idle like any other.
    server.setSessionStatus("ses_test", undefined)
    await until(() => heard.length > 0)
    expect(heard).toEqual(["idle"])
  })

  it("is a turn like any other once the session has shown life", async () => {
    const heard = await starting("ses_test", 60)
    subscription!.expectTurn()
    server.push({ type: "session.status", sessionID: "ses_test", status: { type: "busy" } })
    await until(() => heard.length > 0)
    expect(heard).toEqual(["idle"])
  })

  it("is told apart from the turn before it, which the server refused in words", async () => {
    const heard = await starting(recorded.v1.agent.sessionID, 60)
    subscription!.expectTurn()
    refuse()
    await until(() => heard.includes("idle"), 1500)

    subscription!.turnStarting()
    subscription!.expectTurn()
    await until(() => heard.length > 2)
    expect(heard.slice(2)).toEqual([UNHEARD, "idle"])
  })

  // The answer describes the moment before the prompt: it says nothing of this turn.
  it("is not ended by an answer the server was asked for before the prompt was accepted", async () => {
    server.setStatusDelay(200)
    const heard = await starting("ses_test", 60)
    subscription!.expectTurn()
    await until(() => server.statusPollCount() === 1)
    subscription!.turnStarting()
    subscription!.expectTurn()
    await sleep(260)
    expect(heard).toEqual([])
  })

  it("is not asked about when it has ended by the time the prompt is accepted", async () => {
    const heard = await starting("ses_test", 60)
    server.push({ type: "session.idle", sessionID: "ses_test" })
    await until(() => heard.length > 0)
    subscription!.expectTurn()
    await sleep(150)
    expect(heard).toEqual(["idle"])
    expect(server.statusPollCount()).toBe(0)
  })

  // The error shows the prompt was dealt with, so there is no long wait.
  it("is ended at once when the server refuses the prompt with errors alone", async () => {
    const heard = await starting(recorded.v1.agent.sessionID)
    subscription!.expectTurn()
    refuse()
    await until(() => heard.includes("idle"), 1500)
    expect(heard).toEqual([refusal, "idle"])
  })

  it("is ended at once when those errors come before the prompt is known to be accepted", async () => {
    const heard = await starting(recorded.v1.agent.sessionID)
    refuse()
    await until(() => heard.length > 0)
    subscription!.expectTurn()
    await until(() => heard.includes("idle"), 1500)
    expect(heard).toEqual([refusal, "idle"])
  })

  it("is left to run when the server reports an error and says the session still runs", async () => {
    server.setSessionStatus(recorded.v1.agent.sessionID, { type: "busy" })
    const heard = await starting(recorded.v1.agent.sessionID)
    subscription!.expectTurn()
    refuse()
    await until(() => server.statusPollCount() > 0)
    await sleep(60)
    expect(heard).toEqual([refusal])
  })
})
