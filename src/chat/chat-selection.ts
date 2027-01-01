import { sameSelection, type Preferences, type Selection } from "../preferences"
import { validVariant, type ModelInfo } from "../picker"
import type { AgentCatalogEntry, Selection as WireSelection, UnavailableSelection } from "../protocol"
import type { ConversationManager } from "./conversation-manager"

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

export type ChatSelectionDeps = {
  prefs: Preferences
  manager: Pick<ConversationManager, "active" | "updateActive" | "schedulePersist">
  getModels: () => ReadonlyArray<ModelInfo> | undefined
  getAgents: () => ReadonlyArray<AgentCatalogEntry> | undefined
  hasMessages: () => boolean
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
