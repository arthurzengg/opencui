import { readFileSync } from "node:fs"
import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { startMockOpencode, type MockOpencodeServer } from "./mock-opencode-server"
import { createV1Api } from "../../src/backend/v1"

// A turn's diff as a 1.19.6 scratch server answered it, with a local stub in
// place of the model.
const recordedDiff = JSON.parse(readFileSync(new URL("./recorded/v1-turn-diff.json", import.meta.url), "utf8")) as {
  turns: Record<string, { diff: unknown[] }>
}

let server: MockOpencodeServer

beforeEach(async () => {
  server = await startMockOpencode()
})
afterEach(async () => {
  await server.close()
})

function api(directory = "/ws") {
  return createV1Api(server.url, directory)
}

describe("opencode 1.x adapter (#689)", () => {
  // The host reads this to keep a mentioned file's text in the context part:
  // handed over as `mentionFiles`, a 1.x server would never see the file.
  it("does not take mentioned files as files of the prompt (#844)", () => {
    expect(api().mentionsAsFiles).toBe(false)
  })

  it("answers with the data and the HTTP status", async () => {
    const res = await api().session.create()
    expect(res.error).toBeUndefined()
    expect(res.data?.id).toBe("ses_test")
    expect(res.status).toBe(200)
  })

  // Callers tell a session the server no longer has (404) apart from a failure.
  it("answers a missing session with its 404", async () => {
    const res = await api().session.delete("ses_missing")
    expect(res.data).toBeUndefined()
    expect(res.status).toBe(404)
  })

  it("loads the catalogs the pickers read", async () => {
    const a = api()
    const [agents, providers, commands] = await Promise.all([a.app.agents(), a.config.providers(), a.command.list()])
    expect(Array.isArray(agents.data)).toBe(true)
    expect(providers.data?.providers).toBeDefined()
    expect(Array.isArray(commands.data)).toBe(true)
  })

  it("sends the bound directory with replies and passes list filters through", async () => {
    const a = api("/bound")
    const listed = await a.session.list({ roots: true, limit: 5 })
    expect(Array.isArray(listed.data)).toBe(true)
    const replied = await a.permission.reply("req_1", "once")
    expect(replied.error).toBeUndefined()
    expect(server.permissionReplies).toEqual([expect.objectContaining({ requestID: "req_1", directory: "/bound" })])
  })

  it("streams every event until the signal aborts", async () => {
    const controller = new AbortController()
    const stream = await api().events(controller.signal)
    const iterator = stream[Symbol.asyncIterator]()
    const first = iterator.next()
    await server.awaitClient()
    // A server's first words on the stream come through like any event.
    expect((await first).value).toMatchObject({ payload: { type: "server.connected" } })
    server.push({ type: "session.idle", sessionID: "ses_test" })
    expect((await iterator.next()).value).toMatchObject({ type: "session.idle", properties: { sessionID: "ses_test" } })
    controller.abort()
    expect((await iterator.next()).done).toBe(true)
  })

  // Paths in the diff are relative to the git root, which is not the
  // workspace when the workspace is a folder inside a repository.
  it("reads a turn's diff with the git root its paths are relative to (#809)", async () => {
    server.setTurnDiff("msg_user", recordedDiff.turns.edits!.diff)
    server.setWorktree("/repo")
    const res = await api("/repo/sub").session.diff("ses_test", "msg_user")
    expect(res.data?.root).toBe("/repo")
    expect(res.data?.files.map((f) => `${f.file}:${f.status}`)).toEqual([
      "created.txt:added",
      "doomed.txt:deleted",
      "notes.md:modified",
      "shell.txt:modified",
      "src/sample.ts:modified",
    ])
    expect(server.turnDiffQueries.at(-1)).toMatchObject({ messageID: "msg_user", directory: "/repo/sub" })
  })

  it("reports the status of a health route the server lacks", async () => {
    const res = await api().health()
    expect(res.data).toBeUndefined()
    expect(res.status).toBe(404)
  })
})
