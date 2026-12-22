import type { ChatBlock, ChatMessage, Outbound, ReviewChangeActor, ReviewHunkState, ToolUpdate } from "./protocol"

/**
 * A conversation as the panel shows it. The webview draws it and the host
 * saves it, and both get it by running every host message through
 * `reduceTranscript`: two copies of these rules once disagreed about what a
 * Stop, a removed message or a late reply leaves behind, and a reload then
 * showed a transcript the panel never had (#864).
 */
export type Transcript = {
  messages: ChatMessage[]
  reviewHunks: Record<string, ReviewHunkState>
  busy: boolean
  /**
   * True after the user pressed Stop and before opencode reported the session
   * idle. The last frames of the reply being stopped are dropped meanwhile,
   * so they do not go on extending a message that already reads Stopped.
   */
  aborting: boolean
}

export const emptyTranscript: Transcript = { messages: [], reviewHunks: {}, busy: false, aborting: false }

const beingWritten = (message: ChatMessage) => message.role === "assistant" && Boolean(message.pending)

/** `messages` with the one called `id` changed, and `messages` itself when there is none. */
function withMessage(messages: ChatMessage[], id: string, to: (message: ChatMessage) => ChatMessage): ChatMessage[] {
  const idx = messages.findIndex((m) => m.id === id)
  if (idx < 0) return messages
  const copy = messages.slice()
  copy[idx] = to(messages[idx]!)
  return copy
}

/**
 * `messages` with no reply left being written. One Stop is one Stopped mark:
 * a turn can hold several replies (one per step), and only the last one
 * still being written, `stoppedAt`, carries it.
 */
function closeReplies(messages: ChatMessage[], stoppedAt = -1): ChatMessage[] {
  if (!messages.some(beingWritten)) return messages
  return messages.map((m, i) => {
    if (!beingWritten(m)) return m
    return i === stoppedAt ? { ...m, pending: false, stopped: true } : { ...m, pending: false }
  })
}

function appendText(message: ChatMessage, kind: "text" | "reasoning", delta: string): ChatMessage {
  const last = message.blocks[message.blocks.length - 1]
  const blocks: ChatBlock[] =
    last && last.type === kind
      ? [...message.blocks.slice(0, -1), { type: kind, text: last.text + delta }]
      : [...message.blocks, { type: kind, text: delta }]
  return { ...message, blocks }
}

function upsertTool(message: ChatMessage, update: ToolUpdate, actor?: ReviewChangeActor): ChatMessage {
  const existing = message.blocks.findIndex((b) => b.type === "tool" && b.update.callID === update.callID)
  if (existing < 0) return { ...message, blocks: [...message.blocks, { type: "tool", update, actor }] }
  const blocks = message.blocks.slice()
  const prev = blocks[existing]
  blocks[existing] = { type: "tool", update, actor: actor ?? (prev?.type === "tool" ? prev.actor : undefined) }
  return { ...message, blocks }
}

/**
 * What a host message does to the transcript. A message it does not take
 * hands back `state` itself, and one that changes nothing in the
 * conversation hands back the `messages` and `reviewHunks` it was given: the
 * host reads that to tell whether there is anything to save.
 */
export function reduceTranscript<T extends Transcript>(state: T, msg: Outbound): T {
  const edit = (id: string, to: (message: ChatMessage) => ChatMessage) => withMessage(state.messages, id, to)
  switch (msg.type) {
    case "restore":
      // The stream of the conversation being left is torn down, so the idle
      // that ends a Stop never arrives for it: a stopping state kept here
      // would hold the new conversation's composer until a reload.
      return { ...state, busy: false, aborting: false, messages: msg.messages, reviewHunks: msg.reviewHunks ?? {} }
    case "userMessage": {
      const blocks: ChatBlock[] = (msg.attachments ?? []).map((a) => ({
        type: "attachment",
        mime: a.mime,
        filename: a.filename,
        dataUrl: a.dataUrl,
        bytes: a.bytes,
        storageID: a.storageID,
      }))
      blocks.push({ type: "text", text: msg.text })
      const message: ChatMessage = {
        id: msg.id,
        role: "user",
        blocks,
        ref: msg.ref,
        backendID: msg.backendID,
        mentions: msg.mentions,
        conversationMentions: msg.conversationMentions,
      }
      return { ...state, busy: true, messages: [...state.messages, message] }
    }
    case "userMessageBackendID":
      return { ...state, messages: edit(msg.id, (m) => ({ ...m, backendID: msg.backendID })) }
    case "userMessageContext":
      return { ...state, messages: edit(msg.id, (m) => ({ ...m, context: msg.context })) }
    case "assistantStart":
      // A reply that starts after Stop would be drawn with no Stopped mark
      // once the idle clears its pending flag.
      if (state.aborting) return state
      // The stream can announce again a message the transcript already holds
      // (a re-attach mid-turn, trailing bookkeeping after a reload): a second
      // row with the same id is never right (#585).
      if (state.messages.some((m) => m.id === msg.id)) return state
      return {
        ...state,
        busy: true,
        messages: [...state.messages, { id: msg.id, role: "assistant", blocks: [], pending: true }],
      }
    case "assistantSummary":
      if (state.aborting) return state
      return { ...state, messages: edit(msg.id, (m) => ({ ...m, summary: true })) }
    case "textDelta":
    case "reasoningDelta": {
      if (state.aborting) return state
      const kind = msg.type === "textDelta" ? "text" : "reasoning"
      return { ...state, messages: edit(msg.id, (m) => appendText(m, kind, msg.delta)) }
    }
    case "tool":
      // In-flight churn stops with the turn, but a call's final state is
      // taken: one that finished before the Stop reached it must not read
      // "running" for good.
      if (state.aborting && msg.update.status !== "completed" && msg.update.status !== "error") return state
      return { ...state, messages: edit(msg.id, (m) => upsertTool(m, msg.update, msg.actor)) }
    case "patch": {
      // Taken while stopping too: it tells of files already changed on disk.
      const block: ChatBlock = { type: "patch", files: msg.files, diff: msg.diff, actor: msg.actor }
      return { ...state, messages: edit(msg.id, (m) => ({ ...m, blocks: [...m.blocks, block] })) }
    }
    case "reviewHunkState": {
      const reviewHunks = { ...state.reviewHunks }
      if (msg.state) reviewHunks[msg.key] = msg.state
      else delete reviewHunks[msg.key]
      return { ...state, reviewHunks }
    }
    case "assistantError":
      // For a reply the user stopped, the error is opencode saying the call
      // was cancelled: the reply reads Stopped, not failed.
      if (state.messages.some((m) => m.id === msg.id && m.stopped)) return state
      return { ...state, busy: false, messages: edit(msg.id, (m) => ({ ...m, error: msg.message, pending: false })) }
    case "assistantDone":
      return { ...state, busy: false, messages: edit(msg.id, (m) => ({ ...m, pending: false, usage: msg.usage })) }
    case "assistantUsage":
      // A step that went on to run tools: the turn is still running, and so
      // is the message. Taken while stopping too, like a call's final state:
      // the step has ended and been billed.
      return { ...state, messages: edit(msg.id, (m) => ({ ...m, usage: msg.usage })) }
    case "aborted":
      // A Stop can race the turn's own completion: with the idle already
      // taken there is no turn left to stop, and no further idle will come
      // to end the stopping state, which would leave the composer on
      // "Stopping…" (#579).
      if (!state.busy && !state.messages.some(beingWritten)) return state
      // Still busy: the composer must not offer Send until the idle comes.
      return {
        ...state,
        busy: true,
        aborting: true,
        messages: closeReplies(state.messages, state.messages.findLastIndex(beingWritten)),
      }
    case "sessionBusy":
      return { ...state, busy: true }
    case "sessionIdle":
      // The end of the turn however it got here, a finished reply or the
      // tail of a Stop.
      return { ...state, busy: false, aborting: false, messages: closeReplies(state.messages) }
    case "messageRemoved": {
      // opencode dropped a message from the session (a revert, a redo, its
      // own truncation). If it was the one being written nothing will close
      // it, so the turn is busy only while another still is.
      const messages = state.messages.filter((m) => m.id !== msg.id)
      if (messages.length === state.messages.length) return state
      return { ...state, messages, busy: state.busy && messages.some((m) => m.pending) }
    }
    default:
      return state
  }
}
