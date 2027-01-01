import { sameSelection, type Preferences, type Selection } from "../preferences"
import { validVariant, type ModelInfo } from "../picker"
import type { AgentCatalogEntry, Selection as WireSelection, UnavailableSelection } from "../protocol"
import type { ConversationManager } from "./conversation-manager"
import type { ServerMessageItem } from "./import-session"

const findModel = (models: ReadonlyArray<ModelInfo>, providerID?: string, modelID?: string) =>
  providerID && modelID ? models.find((m) => m.providerID === providerID && m.modelID === modelID) : undefined

/**
 * The model, effort and agent a conversation runs on (#887): its own saved
 * choice where the server still lists it, the last pick in place of what it
 * no longer lists, and the last pick alone for a conversation that saved
 * none. An empty or unknown list proves nothing: a 2.x server lists no model
 * and no agent for its first seconds.
 */
export function resolveSelection(
  saved: Selection | undefined,
  last: Selection,
  models: ReadonlyArray<ModelInfo> | undefined,
  agents: ReadonlyArray<AgentCatalogEntry> | undefined,
): { selection: Selection; unavailable?: UnavailableSelection } {
  if (!saved) return { selection: last }
  const selection = { ...saved }
  const unavailable: UnavailableSelection = {}
  if (models?.length && saved.modelProviderID && saved.modelID) {
    const listed = findModel(models, saved.modelProviderID, saved.modelID)
    if (!listed) {
      unavailable.model = `${saved.modelProviderID}/${saved.modelID}`
      const fallback = findModel(models, last.modelProviderID, last.modelID)
      selection.modelProviderID = fallback?.providerID
      selection.modelID = fallback?.modelID
      selection.modelVariant = fallback ? validVariant(fallback, last.modelVariant) : undefined
    } else if (saved.modelVariant && !validVariant(listed, saved.modelVariant)) {
      unavailable.modelVariant = saved.modelVariant
      selection.modelVariant = undefined
    }
  }
  if (agents?.length && saved.agent && !agents.some((a) => a.name === saved.agent)) {
    unavailable.agent = saved.agent
    selection.agent = agents.some((a) => a.name === last.agent) ? last.agent : undefined
  }
  return Object.keys(unavailable).length > 0 ? { selection, unavailable } : { selection }
}

/**
 * How many of a session's newest messages are read for what it last ran on.
 * Every step of a turn is a message that names it, so a few are enough.
 */
export const TRANSCRIPT_READ_LIMIT = 20

/**
 * What the newest prompt of a server transcript ran on: for a conversation
 * that kept no choice of its own, one from before #887 or a session another
 * client made. A prompt names it under `model`, a reply beside its `mode`;
 * a 2.x prompt names nothing, so either is read. A message whose agent the
 * picker does not list is passed over (a compaction's, a removed agent's),
 * and an effort is kept only where the model lists it.
 */
export function transcriptSelection(
  items: ReadonlyArray<ServerMessageItem>,
  models: ReadonlyArray<ModelInfo>,
  agents: ReadonlyArray<AgentCatalogEntry>,
): Selection | undefined {
  for (const { info } of [...items].reverse()) {
    const ran = info?.role === "user" ? info.model : info?.role === "assistant" ? info : undefined
    if (!info || !ran?.providerID || !ran.modelID) continue
    const agent = info.agent || info.mode || undefined
    if (agent && !agents.some((a) => a.name === agent)) continue
    const listed = findModel(models, ran.providerID, ran.modelID)
    return {
      modelProviderID: ran.providerID,
      modelID: ran.modelID,
      modelVariant: listed ? validVariant(listed, ran.variant) : undefined,
      agent,
    }
  }
  return undefined
}

export type ChatSelectionDeps = {
  prefs: Preferences
  manager: Pick<ConversationManager, "active" | "updateActive" | "schedulePersist">
  getModels: () => ReadonlyArray<ModelInfo> | undefined
  getAgents: () => ReadonlyArray<AgentCatalogEntry> | undefined
  hasMessages: () => boolean
  /**
   * The newest messages of the open conversation's session as the server
   * lists them: none for a conversation that has no session, `undefined`
   * when they cannot be read now.
   */
  readTranscript: () => Promise<ReadonlyArray<ServerMessageItem> | undefined>
  /** Sends what is in force to the webview. */
  post: () => void
}

/**
 * Each conversation's own model, effort and agent (#887). A conversation
 * follows the last pick until its first prompt; from then on it keeps what
 * that prompt ran on, a pick made in it changes that, and coming back to it
 * puts it in force again. A pick is also the last pick: where a new
 * conversation starts.
 */
export class ChatSelection {
  private unavailable?: UnavailableSelection
  /** Conversations whose server transcript was read for a choice, so that each is read once. */
  private read = new Set<string>()

  constructor(private deps: ChatSelectionDeps) {}

  /**
   * Puts the open conversation's choice in force. Called on every way into
   * a conversation, and again when the server's lists change: what a saved
   * choice names may have gone, or come back.
   */
  enter() {
    const saved = this.deps.manager.active().selection
    const resolved = resolveSelection(saved, this.deps.prefs.lastPicked(), this.deps.getModels(), this.deps.getAgents())
    const noted = this.unavailable
    this.unavailable = resolved.unavailable
    // A change of what is in force is posted by whoever listens to the preferences; the note alone is not.
    const changed = this.deps.prefs.enter(saved ? resolved.selection : undefined)
    if (!changed && JSON.stringify(noted) !== JSON.stringify(this.unavailable)) this.deps.post()
    if (!saved) void this.adopt()
  }

  /**
   * A conversation with no choice of its own takes what its server session
   * last ran on, once the server's lists are known: they say which agents
   * are the picker's and which efforts a model has.
   */
  private async adopt() {
    const id = this.deps.manager.active().id
    const models = this.deps.getModels()
    const agents = this.deps.getAgents()
    if (this.read.has(id) || !models?.length || !agents?.length) return
    this.read.add(id)
    const items = await this.deps.readTranscript().catch(() => undefined)
    if (!items) {
      this.read.delete(id)
      return
    }
    const open = this.deps.manager.active()
    // Left since, or given a choice by a prompt or a pick while the server answered.
    if (open.id !== id || open.selection) return
    const selection = transcriptSelection(items, models, agents)
    if (!selection) return
    this.deps.manager.updateActive((c) => ({ ...c, selection }))
    this.deps.manager.schedulePersist()
    this.enter()
  }

  /** The user picked a model, an effort or an agent. */
  picked() {
    // A conversation nobody has prompted follows the last pick, which this pick has just become.
    if (this.deps.manager.active().selection || this.deps.hasMessages()) this.remember()
  }

  /** The open conversation takes what is in force as its own: as a prompt starts, and at a pick made in it. */
  remember() {
    const selection = this.deps.prefs.get()
    const saved = this.deps.manager.active().selection
    if (!saved || !sameSelection(saved, selection)) {
      this.deps.manager.updateActive((c) => ({ ...c, selection }))
      this.deps.manager.schedulePersist()
    }
    this.deps.prefs.enter(selection)
    if (!this.unavailable) return
    this.unavailable = undefined
    this.deps.post()
  }

  /** What the webview shows. */
  wire(): WireSelection {
    const sel = this.deps.prefs.get()
    const model = sel.modelProviderID && sel.modelID ? `${sel.modelProviderID}/${sel.modelID}` : undefined
    return { agent: sel.agent, model, modelVariant: sel.modelVariant, ...(this.unavailable ? { unavailable: this.unavailable } : {}) }
  }
}
