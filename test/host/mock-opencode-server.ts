/**
 * Lightweight mock of the opencode HTTP server used in E2E tests.
 *
 * It implements just enough of the surface to let `@opencode-ai/sdk` start
 * a session, send a prompt, and stream events. Tests drive the response by
 * pushing scripted events into the server's SSE stream.
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http"
import { AddressInfo } from "node:net"

export type ScriptedEvent =
  | { type: "session.idle"; sessionID: string }
  | { type: "message.updated"; info: Record<string, unknown> }
  | { type: "message.part.updated"; part: Record<string, unknown> }
  | {
      type: "message.part.delta"
      sessionID: string
      messageID: string
      partID: string
      field: string
      delta: string
    }
  | { type: "session.error"; error: { name?: string; data?: { message?: string } } }
  | { type: "session.status"; sessionID: string; status: { type: string } }
  | { type: "session.created"; info: Record<string, unknown> }
  | { type: "session.updated"; info: Record<string, unknown> }

export type MockOpencodeServer = {
  url: string
  port: number
  push: (event: ScriptedEvent) => void
  /** Resolves once at least one SSE client connects. */
  awaitClient: () => Promise<void>
  /**
   * Leave event stream requests unanswered until `releaseStreams()`: the
   * moments in which a client has asked for the stream and the server has
   * not opened it yet.
   */
  holdStreams: () => void
  releaseStreams: () => void
  /** End every open SSE response (a transport drop) while the server stays up. */
  dropClients: () => void
  /** Records of every prompt the SDK pushed to the server. */
  prompts: Array<{ sessionID: string; body: unknown }>
  /** Records of every revert call. */
  reverts: Array<{ sessionID: string; body: unknown }>
  /**
   * HTTP status POST /session/{id}/revert replies with (default 200).
   * 0 destroys the socket without replying, so the client-side call throws.
   */
  setRevertStatus: (status: number) => void
  /**
   * HTTP status POST /session (create) replies with (default 200).
   * 0 destroys the socket without replying, so the client-side call throws.
   */
  setSessionCreateStatus: (status: number) => void
  /**
   * HTTP status POST /session/{id}/summarize replies with (default 200).
   * 0 destroys the socket without replying, so the client-side call throws.
   */
  setSummarizeStatus: (status: number) => void
  /**
   * HTTP status POST /session/{id}/prompt_async replies with (default 204).
   * A 4xx/5xx makes the SDK surface `res.error`; 0 destroys the socket so the
   * call throws. Both drive the post-dispatch failSend path (session already
   * created, Main task already recorded).
   */
  setPromptStatus: (status: number) => void
  /**
   * HTTP status POST /session/{id}/command replies with (default 200).
   * A 4xx/5xx makes the SDK surface `res.error`; 0 destroys the socket so the
   * call throws. Both drive the post-dispatch custom-command failSend path.
   */
  setCommandStatus: (status: number) => void
  /** Records of every unrevert (redo) call's sessionID. */
  unreverts: string[]
  /** Records of every fork call. */
  forks: Array<{ sessionID: string; body: unknown }>
  /** SessionIDs passed to POST /session/{id}/abort, in call order. */
  aborts: string[]
  /** Configure the direct children returned by GET /session/{id}/children. */
  setChildren: (parentID: string, childIDs: string[]) => void
  /** Records of every session.command call. */
  commandCalls: Array<{ sessionID: string; body: unknown }>
  /** Configure what GET /command returns. */
  setCommands: (commands: Array<Record<string, unknown>>) => void
  /** Number of GET /config/providers requests served so far. */
  providerFetches: () => number
  /** Configure what GET /config/providers returns (default: none). */
  setProviders: (providers: Array<Record<string, unknown>>) => void
  /** Configure what GET /agent returns (default: one primary agent). */
  setAgents: (agents: Array<Record<string, unknown>>) => void
  /** Configure what GET /session (session.list) returns (default: none). */
  setSessions: (sessions: Array<Record<string, unknown>>) => void
  /** Query string of every GET /session call, in call order. */
  sessionListQueries: Array<Record<string, string>>
  /** Configure what GET /session/{id}/message (session.messages) returns for one session. */
  setSessionMessages: (sessionID: string, items: Array<Record<string, unknown>>) => void
  /**
   * Configure what GET /session/{id}/diff answers: the turn's diff, keyed by
   * the user message that began the turn. An unknown message answers `[]`, as
   * the server does (recorded from 1.19.6).
   */
  setTurnDiff: (messageID: string, files: unknown[]) => void
  /** Query string of every GET /session/{id}/diff call, in call order. */
  turnDiffQueries: Array<Record<string, string>>
  /** The git root GET /path reports (default: the request's directory). */
  setWorktree: (worktree: string | undefined) => void
  /** Session ids of every DELETE /session/{id} call, in call order. */
  sessionDeletes: string[]
  /**
   * HTTP status DELETE /session/{id} replies with for a listed session
   * (default 200, which also drops it from the list). 0 destroys the socket
   * so the call throws. An unlisted session always answers 404.
   */
  setSessionDeleteStatus: (status: number) => void
  /** Every PATCH /session/{id} call (session.update), in call order. */
  sessionUpdates: Array<{ sessionID: string; body: unknown }>
  /**
   * HTTP status PATCH /session/{id} replies with for a listed session
   * (default 200, which also applies the title). An unlisted session always
   * answers 404.
   */
  setSessionUpdateStatus: (status: number) => void
  /**
   * Configure what GET /session/status returns. Pass `undefined` to clear
   * the entry. Tests use this to drive the watchdog's recovery path.
   */
  setSessionStatus: (sessionID: string, status: { type: "idle" | "busy" | "retry" } | undefined) => void
  /**
   * Delay GET /session/status responses by `ms` (0 = immediate). Tests use
   * this to race stream events against an in-flight watchdog poll.
   */
  setStatusDelay: (ms: number) => void
  /** Number of times GET /session/status has been called. */
  statusPollCount: () => number
  /** Records of every mcp.add body, and the server name for each lifecycle/auth call. */
  mcpAddCalls: Array<{ body: unknown }>
  mcpConnectCalls: string[]
  mcpDisconnectCalls: string[]
  mcpAuthenticateCalls: string[]
  mcpAuthRemoveCalls: string[]
  /** Records of every provider credential removal (DELETE /auth/{id}). */
  providerAuthRemoveCalls: string[]
  /** Toggle the DELETE /auth/{id} route off to simulate an older opencode (404). */
  setAuthRemoveSupported: (v: boolean) => void
  /** Configure what GET /mcp returns. */
  setMcpStatus: (map: Record<string, { status: string; error?: string }>) => void
  /** Records of every v2 permission reply (POST /permission/{requestID}/reply). */
  permissionReplies: Array<{ requestID: string; body: unknown; directory: string | null }>
  /** Records of every v2 question reply or reject. */
  questionReplies: Array<{ requestID: string; action: "reply" | "reject"; body: unknown; directory: string | null }>
  /** Records of every call to the deprecated per-session permission route. */
  legacyPermissionResponds: Array<{ sessionID: string; permissionID: string; body: unknown }>
  close: () => Promise<void>
}

export async function startMockOpencode(): Promise<MockOpencodeServer> {
  const sseClients: ServerResponse[] = []
  /** Events pushed while no client was connected; flushed on the next connect. */
  const pendingEvents: string[] = []
  const prompts: Array<{ sessionID: string; body: unknown }> = []
  const reverts: Array<{ sessionID: string; body: unknown }> = []
  let revertStatus = 200
  let sessionCreateStatus = 200
  let summarizeStatus = 200
  let promptStatus = 204
  let commandStatus = 200
  const unreverts: string[] = []
  const forks: Array<{ sessionID: string; body: unknown }> = []
  const aborts: string[] = []
  const childrenByParent = new Map<string, string[]>()
  const commandCalls: Array<{ sessionID: string; body: unknown }> = []
  const permissionReplies: Array<{ requestID: string; body: unknown; directory: string | null }> = []
  const questionReplies: Array<{ requestID: string; action: "reply" | "reject"; body: unknown; directory: string | null }> = []
  const legacyPermissionResponds: Array<{ sessionID: string; permissionID: string; body: unknown }> = []
  let commands: Array<Record<string, unknown>> = []
  let providers: Array<Record<string, unknown>> = []
  let providerFetches = 0
  let sessions: Array<Record<string, unknown>> = []
  const sessionDeletes: string[] = []
  let sessionDeleteStatus = 200
  const sessionUpdates: Array<{ sessionID: string; body: unknown }> = []
  let sessionUpdateStatus = 200
  const sessionListQueries: Array<Record<string, string>> = []
  const sessionMessages = new Map<string, Array<Record<string, unknown>>>()
  const turnDiffs = new Map<string, unknown[]>()
  const turnDiffQueries: Array<Record<string, string>> = []
  let worktree: string | undefined
  let agents: Array<Record<string, unknown>> = [
    {
      name: "default",
      mode: "primary",
      builtIn: true,
      permission: { edit: "allow", bash: {} },
      tools: {},
      options: {},
    },
  ]
  const sessionStatuses = new Map<string, { type: "idle" | "busy" | "retry" }>()
  let statusDelayMs = 0
  let statusPolls = 0
  let mcpStatus: Record<string, { status: string; error?: string }> = {}
  const mcpAddCalls: Array<{ body: unknown }> = []
  const mcpConnectCalls: string[] = []
  const mcpDisconnectCalls: string[] = []
  const mcpAuthenticateCalls: string[] = []
  const mcpAuthRemoveCalls: string[] = []
  const providerAuthRemoveCalls: string[] = []
  let authRemoveSupported = true
  let clientResolver: (() => void) | undefined
  let streamsHeld = false
  const heldStreams: Array<() => void> = []

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res)
  })

  async function readBody(req: IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        try {
          resolve(text ? JSON.parse(text) : undefined)
        } catch (e) {
          reject(e)
        }
      })
    })
  }

  function reply(res: ServerResponse, status: number, body: unknown) {
    res.statusCode = status
    res.setHeader("content-type", "application/json")
    res.end(body === undefined ? "" : JSON.stringify(body))
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost")
    const path = url.pathname
    if (process.env.MOCK_OPENCODE_DEBUG) console.error(`[mock] ${req.method} ${path}`)

    // SSE event stream (the SDK calls client.global.event which hits /global/event)
    if (path === "/global/event" || path === "/event") {
      const open = () => {
        res.statusCode = 200
        res.setHeader("content-type", "text/event-stream")
        res.setHeader("cache-control", "no-cache")
        res.setHeader("connection", "keep-alive")
        // A server's first words on every stream (recorded from 1.18.30 and
        // 1.19.6). The panel takes the stream for open once it has them.
        res.write(`data: ${JSON.stringify({ payload: { id: "evt_25dcfc93f001JWPFKMhNzgzIX5", type: "server.connected", properties: {} } })}\n\n`)
        sseClients.push(res)
        for (const line of pendingEvents.splice(0)) res.write(line)
        if (clientResolver) {
          clientResolver()
          clientResolver = undefined
        }
      }
      if (streamsHeld) heldStreams.push(open)
      else open()
      req.on("close", () => {
        const i = sseClients.indexOf(res)
        if (i >= 0) sseClients.splice(i, 1)
      })
      return
    }

    // App agents endpoint
    if (path === "/agent" && req.method === "GET") {
      reply(res, 200, agents)
      return
    }

    // Providers
    if (path === "/config/providers" && req.method === "GET") {
      providerFetches++
      reply(res, 200, { providers, default: {} })
      return
    }

    // Custom command list
    if (path === "/command" && req.method === "GET") {
      reply(res, 200, commands)
      return
    }

    // Session list (session.list). Honours the query the way the real
    // server does: roots drops child sessions, search is a title substring
    // match, limit caps the page.
    if (path === "/session" && req.method === "GET") {
      const query = Object.fromEntries(url.searchParams)
      sessionListQueries.push(query)
      let rows = sessions
      if (query.roots === "true") rows = rows.filter((s) => !s.parentID)
      if (query.search) {
        const needle = query.search.toLowerCase()
        rows = rows.filter((s) => String(s.title ?? "").toLowerCase().includes(needle))
      }
      if (query.limit) rows = rows.slice(0, Number(query.limit))
      reply(res, 200, rows)
      return
    }

    // Session delete (#660): drops the row so a later GET /session no longer
    // lists it, the way the real server behaves.
    const deleteMatch = path.match(/^\/session\/([^/]+)$/)
    if (deleteMatch && req.method === "DELETE") {
      const id = deleteMatch[1]!
      sessionDeletes.push(id)
      if (sessionDeleteStatus === 0) {
        req.socket.destroy()
        return
      }
      if (!sessions.some((s) => s.id === id)) {
        reply(res, 404, { error: "session not found" })
        return
      }
      if (sessionDeleteStatus === 200) {
        sessions = sessions.filter((s) => s.id !== id)
        reply(res, 200, true)
      } else {
        reply(res, sessionDeleteStatus, { error: "scripted session.delete failure" })
      }
      return
    }

    // Session update (#662): applies a title the way the real server does.
    if (deleteMatch && req.method === "PATCH") {
      const id = deleteMatch[1]!
      const body = await readBody(req)
      sessionUpdates.push({ sessionID: id, body })
      const row = sessions.find((s) => s.id === id)
      if (!row) {
        reply(res, 404, { error: "session not found" })
        return
      }
      if (sessionUpdateStatus === 200) {
        const title = (body as { title?: unknown } | null)?.title
        if (typeof title === "string") row.title = title
        reply(res, 200, row)
      } else {
        reply(res, sessionUpdateStatus, { error: "scripted session.update failure" })
      }
      return
    }

    // Session transcript (session.messages)
    const messagesMatch = path.match(/^\/session\/([^/]+)\/message$/)
    if (messagesMatch && req.method === "GET") {
      reply(res, 200, sessionMessages.get(messagesMatch[1]!) ?? [])
      return
    }

    // The turn's diff (#809). Bodies are set by tests from recorded answers.
    if (path.match(/^\/session\/[^/]+\/diff$/) && req.method === "GET") {
      const query = Object.fromEntries(url.searchParams)
      turnDiffQueries.push(query)
      reply(res, 200, turnDiffs.get(query.messageID ?? "") ?? [])
      return
    }
    // Where the project lives; the shape is recorded from 1.19.6.
    if (path === "/path" && req.method === "GET") {
      const directory = url.searchParams.get("directory") ?? ""
      reply(res, 200, {
        home: "/home/scratch",
        state: "/home/scratch/.local/state/opencode",
        config: "/home/scratch/.config/opencode",
        worktree: worktree ?? directory,
        directory,
      })
      return
    }

    // Session create
    if (path === "/session" && req.method === "POST") {
      if (sessionCreateStatus === 0) {
        req.socket.destroy()
        return
      }
      if (sessionCreateStatus === 200) reply(res, 200, { id: "ses_test", title: "Test Session" })
      else reply(res, sessionCreateStatus, { error: "scripted session.create failure" })
      return
    }

    // Session prompt (sync) and prompt_async — both record into prompts.
    const promptMatch = path.match(/^\/session\/([^/]+)\/(?:message|prompt_async)$/)
    if (promptMatch && req.method === "POST") {
      const body = await readBody(req)
      prompts.push({ sessionID: promptMatch[1]!, body })
      if (promptStatus === 0) {
        req.socket.destroy()
        return
      }
      if (promptStatus === 204) {
        res.statusCode = 204
        res.end()
      } else {
        reply(res, promptStatus, { error: "scripted prompt failure" })
      }
      return
    }

    // Session command — runs a custom command; returns the created message.
    const commandMatch = path.match(/^\/session\/([^/]+)\/command$/)
    if (commandMatch && req.method === "POST") {
      const body = await readBody(req)
      commandCalls.push({ sessionID: commandMatch[1]!, body })
      if (commandStatus === 0) {
        req.socket.destroy()
        return
      }
      if (commandStatus === 200) {
        reply(res, 200, { info: { id: "msg_cmd", role: "assistant", sessionID: commandMatch[1] }, parts: [] })
      } else {
        reply(res, commandStatus, { error: "scripted command failure" })
      }
      return
    }

    // Built-in command endpoints: /compact → summarize, /init → init.
    if (path.match(/^\/session\/[^/]+\/summarize$/) && req.method === "POST") {
      await readBody(req)
      if (summarizeStatus === 0) {
        req.socket.destroy()
        return
      }
      if (summarizeStatus === 200) reply(res, 200, true)
      else reply(res, summarizeStatus, { error: "scripted summarize failure" })
      return
    }
    if (path.match(/^\/session\/[^/]+\/init$/) && req.method === "POST") {
      await readBody(req)
      reply(res, 200, true)
      return
    }

    // Session revert
    const revertMatch = path.match(/^\/session\/([^/]+)\/revert$/)
    if (revertMatch && req.method === "POST") {
      const body = await readBody(req)
      reverts.push({ sessionID: revertMatch[1]!, body })
      if (revertStatus === 0) {
        req.socket.destroy()
        return
      }
      if (revertStatus === 200) reply(res, 200, { id: revertMatch[1] })
      else reply(res, revertStatus, { error: "scripted revert failure" })
      return
    }

    // Session unrevert (the /redo endpoint)
    const unrevertMatch = path.match(/^\/session\/([^/]+)\/unrevert$/)
    if (unrevertMatch && req.method === "POST") {
      unreverts.push(unrevertMatch[1]!)
      reply(res, 200, { id: unrevertMatch[1], title: "Test Session" })
      return
    }

    // Session fork (the /fork endpoint) — returns a NEW session.
    const forkMatch = path.match(/^\/session\/([^/]+)\/fork$/)
    if (forkMatch && req.method === "POST") {
      const body = await readBody(req)
      forks.push({ sessionID: forkMatch[1]!, body })
      reply(res, 200, { id: "ses_forked", title: "Forked session" })
      return
    }

    // Session abort
    const abortMatch = path.match(/^\/session\/([^/]+)\/abort$/)
    if (abortMatch && req.method === "POST") {
      aborts.push(abortMatch[1]!)
      reply(res, 200, true)
      return
    }

    // Session children — direct children only (the SDK/extension recurses).
    const childrenMatch = path.match(/^\/session\/([^/]+)\/children$/)
    if (childrenMatch && req.method === "GET") {
      const kids = (childrenByParent.get(childrenMatch[1]!) ?? []).map((id) => ({ id, parentID: childrenMatch[1] }))
      reply(res, 200, kids)
      return
    }

    // Session status (used by the watchdog recovery path)
    if (path === "/session/status" && req.method === "GET") {
      statusPolls++
      const body: Record<string, { type: string }> = {}
      for (const [sid, status] of sessionStatuses) body[sid] = status
      if (statusDelayMs > 0) {
        setTimeout(() => reply(res, 200, body), statusDelayMs)
        return
      }
      reply(res, 200, body)
      return
    }

    // MCP management. Order matters: the /auth/authenticate route must be
    // checked before the bare /auth route below.
    if (path === "/mcp" && req.method === "GET") {
      reply(res, 200, mcpStatus)
      return
    }
    if (path === "/mcp" && req.method === "POST") {
      const body = (await readBody(req)) as { name?: string }
      mcpAddCalls.push({ body })
      if (body?.name) mcpStatus[body.name] = { status: "connected" }
      reply(res, 200, mcpStatus)
      return
    }
    const mcpAuthenticateMatch = path.match(/^\/mcp\/([^/]+)\/auth\/authenticate$/)
    if (mcpAuthenticateMatch && req.method === "POST") {
      mcpAuthenticateCalls.push(mcpAuthenticateMatch[1]!)
      reply(res, 200, { status: "connected" })
      return
    }
    const mcpAuthMatch = path.match(/^\/mcp\/([^/]+)\/auth$/)
    if (mcpAuthMatch && req.method === "DELETE") {
      mcpAuthRemoveCalls.push(mcpAuthMatch[1]!)
      reply(res, 200, { success: true })
      return
    }
    const mcpConnectMatch = path.match(/^\/mcp\/([^/]+)\/connect$/)
    if (mcpConnectMatch && req.method === "POST") {
      mcpConnectCalls.push(mcpConnectMatch[1]!)
      reply(res, 200, true)
      return
    }
    const mcpDisconnectMatch = path.match(/^\/mcp\/([^/]+)\/disconnect$/)
    if (mcpDisconnectMatch && req.method === "POST") {
      mcpDisconnectCalls.push(mcpDisconnectMatch[1]!)
      reply(res, 200, true)
      return
    }

    // Provider credential removal — the untyped DELETE the ProviderManager
    // issues. `authRemoveSupported = false` simulates an older opencode whose
    // server lacks the route (404 → "unsupported" in removeProviderAuth).
    const authRemoveMatch = path.match(/^\/auth\/([^/]+)$/)
    if (authRemoveMatch && req.method === "DELETE") {
      if (!authRemoveSupported) {
        res.statusCode = 404
        res.end()
        return
      }
      providerAuthRemoveCalls.push(decodeURIComponent(authRemoveMatch[1]!))
      reply(res, 200, true)
      return
    }

    // v2 reply routes (#609). The deprecated per-session permission route is
    // recorded separately so a test can assert it is never used.
    const permissionReplyMatch = path.match(/^\/permission\/([^/]+)\/reply$/)
    if (permissionReplyMatch && req.method === "POST") {
      const body = await readBody(req)
      permissionReplies.push({
        requestID: decodeURIComponent(permissionReplyMatch[1]!),
        body,
        directory: url.searchParams.get("directory"),
      })
      reply(res, 200, true)
      return
    }
    const questionReplyMatch = path.match(/^\/question\/([^/]+)\/(reply|reject)$/)
    if (questionReplyMatch && req.method === "POST") {
      const action = questionReplyMatch[2] as "reply" | "reject"
      const body = action === "reply" ? await readBody(req) : undefined
      questionReplies.push({
        requestID: decodeURIComponent(questionReplyMatch[1]!),
        action,
        body,
        directory: url.searchParams.get("directory"),
      })
      reply(res, 200, true)
      return
    }
    const legacyPermissionMatch = path.match(/^\/session\/([^/]+)\/permissions\/([^/]+)$/)
    if (legacyPermissionMatch && req.method === "POST") {
      const body = await readBody(req)
      legacyPermissionResponds.push({
        sessionID: legacyPermissionMatch[1]!,
        permissionID: legacyPermissionMatch[2]!,
        body,
      })
      reply(res, 200, true)
      return
    }

    // Health (used by some SDK clients before connecting)
    if (path === "/" && req.method === "GET") {
      reply(res, 200, { ok: true })
      return
    }

    res.statusCode = 404
    res.end()
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    push(event) {
      // SSE format: "data: {json}\n\n"
      const line = `data: ${JSON.stringify({ type: event.type, properties: event })}\n\n`
      if (sseClients.length === 0) {
        // Buffer instead of dropping. ChatView attaches its SSE subscription
        // on the send paths, and awaiting the Inbound message only guarantees
        // the subscribe call was issued — not that its HTTP request reached
        // this server. A test scripting an event right after `send` races
        // that request; losing the race silently discarded the event and left
        // the assertion waiting on an effect that could never arrive, which
        // read as an intermittent "condition not met in time" under load.
        // Replaying to the first client to connect closes the window without
        // every call site having to know which Inbound message subscribes.
        pendingEvents.push(line)
        return
      }
      for (const client of sseClients) client.write(line)
    },
    awaitClient() {
      if (sseClients.length > 0) return Promise.resolve()
      return new Promise<void>((resolve) => {
        clientResolver = resolve
      })
    },
    holdStreams() {
      streamsHeld = true
    },
    releaseStreams() {
      streamsHeld = false
      for (const open of heldStreams.splice(0)) open()
    },
    dropClients() {
      // Splice first so a push racing the client's own close never writes to
      // an ended response.
      for (const c of sseClients.splice(0)) c.end()
    },
    prompts,
    reverts,
    permissionReplies,
    sessionListQueries,
    questionReplies,
    legacyPermissionResponds,
    setRevertStatus(status) {
      revertStatus = status
    },
    setSessionCreateStatus(status) {
      sessionCreateStatus = status
    },
    setSummarizeStatus(status) {
      summarizeStatus = status
    },
    setPromptStatus(status) {
      promptStatus = status
    },
    setCommandStatus(status) {
      commandStatus = status
    },
    unreverts,
    forks,
    aborts,
    setChildren(parentID, childIDs) {
      childrenByParent.set(parentID, childIDs)
    },
    commandCalls,
    setCommands(next) {
      commands = next
    },
    providerFetches: () => providerFetches,
    setProviders(next) {
      providers = next
    },
    setAgents(next) {
      agents = next
    },
    setSessions(next) {
      sessions = next
    },
    sessionDeletes,
    setSessionDeleteStatus(status) {
      sessionDeleteStatus = status
    },
    sessionUpdates,
    setSessionUpdateStatus(status) {
      sessionUpdateStatus = status
    },
    setSessionMessages(sessionID, items) {
      sessionMessages.set(sessionID, items)
    },
    setTurnDiff(messageID, files) {
      turnDiffs.set(messageID, files)
    },
    turnDiffQueries,
    setWorktree(next) {
      worktree = next
    },
    setSessionStatus(sessionID, status) {
      if (status) sessionStatuses.set(sessionID, status)
      else sessionStatuses.delete(sessionID)
    },
    setStatusDelay(ms) {
      statusDelayMs = ms
    },
    statusPollCount() {
      return statusPolls
    },
    mcpAddCalls,
    mcpConnectCalls,
    mcpDisconnectCalls,
    mcpAuthenticateCalls,
    mcpAuthRemoveCalls,
    providerAuthRemoveCalls,
    setAuthRemoveSupported(v) {
      authRemoveSupported = v
    },
    setMcpStatus(map) {
      mcpStatus = map
    },
    async close() {
      for (const c of sseClients) c.end()
      // A client that dropped its event stream leaves a connection the server
      // waits seconds for before it counts as closed.
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
