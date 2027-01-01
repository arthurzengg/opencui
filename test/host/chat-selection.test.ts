import { describe, it, expect, vi } from "vitest"
import * as vscode from "vscode"
import { ChatSelection, resolveSelection } from "../../src/chat/chat-selection"
import type { SavedConversation } from "../../src/chat/conversation-store"
import type { ModelInfo } from "../../src/picker"
import { Preferences, type Selection } from "../../src/preferences"

const OPUS: ModelInfo = { providerID: "anthropic", modelID: "opus", variants: ["low", "high"] }
const SONNET: ModelInfo = { providerID: "anthropic", modelID: "sonnet", variants: ["low"] }
const GPT: ModelInfo = { providerID: "openai", modelID: "gpt-5.5", variants: ["low", "high"] }
const AGENTS = [{ name: "build" }, { name: "plan" }]

const onOpus: Selection = { modelProviderID: "anthropic", modelID: "opus", modelVariant: "high", agent: "plan" }
const onGpt: Selection = { modelProviderID: "openai", modelID: "gpt-5.5", modelVariant: "low", agent: "build" }

describe("resolveSelection (#887)", () => {
  it("runs a conversation that saved nothing on the last pick", () => {
    expect(resolveSelection(undefined, onGpt, [OPUS], AGENTS)).toEqual({ selection: onGpt })
  })

  it("keeps a conversation's own choice while the server lists it, and while the lists say nothing", () => {
    expect(resolveSelection(onOpus, onGpt, [OPUS, GPT], AGENTS)).toEqual({ selection: onOpus })
    // A 2.x server lists no model and no agent for its first seconds.
    expect(resolveSelection(onOpus, onGpt, [], [])).toEqual({ selection: onOpus })
    expect(resolveSelection(onOpus, onGpt, undefined, undefined)).toEqual({ selection: onOpus })
  })

  it("puts the last pick's model and effort in place of a model that is gone, and names it", () => {
    expect(resolveSelection(onOpus, onGpt, [GPT], AGENTS)).toEqual({
      selection: { modelProviderID: "openai", modelID: "gpt-5.5", modelVariant: "low", agent: "plan" },
      unavailable: { model: "anthropic/opus" },
    })
    // The last pick's effort only where that model offers it.
    const lastOnSonnetHigh = { modelProviderID: "anthropic", modelID: "sonnet", modelVariant: "high" }
    expect(resolveSelection(onOpus, lastOnSonnetHigh, [SONNET], AGENTS).selection).toEqual({
      modelProviderID: "anthropic",
      modelID: "sonnet",
      modelVariant: undefined,
      agent: "plan",
    })
  })

  it("leaves the model to opencode when the last pick's is gone too", () => {
    expect(resolveSelection(onOpus, onGpt, [SONNET], AGENTS)).toEqual({
      selection: { modelProviderID: undefined, modelID: undefined, modelVariant: undefined, agent: "plan" },
      unavailable: { model: "anthropic/opus" },
    })
  })

  it("drops an effort its model no longer offers, and names it", () => {
    const opusWithoutHigh = { ...OPUS, variants: ["low"] }
    expect(resolveSelection(onOpus, onGpt, [opusWithoutHigh], AGENTS)).toEqual({
      selection: { ...onOpus, modelVariant: undefined },
      unavailable: { modelVariant: "high" },
    })
  })

  it("puts the last pick's agent in place of one that is gone, or the default when that is gone too", () => {
    expect(resolveSelection(onOpus, onGpt, [OPUS], [{ name: "build" }])).toEqual({
      selection: { ...onOpus, agent: "build" },
      unavailable: { agent: "plan" },
    })
    expect(resolveSelection(onOpus, onGpt, [OPUS], [{ name: "review" }])).toEqual({
      selection: { ...onOpus, agent: undefined },
      unavailable: { agent: "plan" },
    })
  })
})

function makePrefs() {
  const store = new Map<string, unknown>()
  return new Preferences({
    keys: () => [...store.keys()],
    get: (key: string, fallback?: unknown) => (store.has(key) ? store.get(key) : fallback),
    update: async (key: string, value: unknown) => void store.set(key, value),
  } as unknown as vscode.Memento)
}

function conversation(over: Partial<SavedConversation> = {}): SavedConversation {
  return { id: "conv_a", title: "A", createdAt: 1, updatedAt: 1, messages: [], ...over }
}

/** The selection of one open conversation at a time, over the real preferences. */
function makeSelection(open: SavedConversation = conversation()) {
  const state = { open, messages: 0, models: [OPUS, SONNET, GPT] as ModelInfo[] | undefined, agents: AGENTS as typeof AGENTS | undefined }
  const prefs = makePrefs()
  const post = vi.fn()
  const schedulePersist = vi.fn()
  const selection = new ChatSelection({
    prefs,
    manager: {
      active: () => state.open,
      updateActive: (fn) => {
        state.open = fn(state.open)
      },
      schedulePersist,
    },
    getModels: () => state.models,
    getAgents: () => state.agents,
    hasMessages: () => state.messages > 0,
    post,
  })
  prefs.onPick(() => selection.picked())
  return { state, prefs, post, schedulePersist, selection }
}

describe("ChatSelection (#887)", () => {
  it("lets a conversation follow the last pick until its first prompt, which it then keeps", async () => {
    const { state, prefs, selection, schedulePersist } = makeSelection()
    selection.enter()
    await prefs.setModel("openai", "gpt-5.5", "low")
    // Nothing of its own yet: a pick made elsewhere later must still reach it.
    expect(state.open.selection).toBeUndefined()

    selection.remember()
    expect(state.open.selection).toEqual({ modelProviderID: "openai", modelID: "gpt-5.5", modelVariant: "low", agent: undefined })
    expect(schedulePersist).toHaveBeenCalledTimes(1)
    // A second prompt on the same choice has nothing to save.
    selection.remember()
    expect(schedulePersist).toHaveBeenCalledTimes(1)
  })

  it("takes a pick made in a conversation that has run as that conversation's own, and leaves its date alone", async () => {
    // A conversation from before this was kept has messages and no choice of its own.
    const { state, prefs } = makeSelection(conversation({ updatedAt: 42 }))
    state.messages = 2
    await prefs.setAgent("plan")
    expect(state.open.selection).toMatchObject({ agent: "plan" })
    expect(state.open.updatedAt).toBe(42)

    // One emptied by an undo keeps a choice of its own, and a pick still changes it.
    state.messages = 0
    await prefs.setModel("anthropic", "opus", "high")
    expect(state.open.selection).toEqual(onOpus)
  })

  it("puts a conversation's own choice in force as it is entered, and the last pick for one that has none", async () => {
    const { state, prefs, selection } = makeSelection()
    await prefs.setModel("openai", "gpt-5.5", "low")
    await prefs.setAgent("build")

    state.open = conversation({ id: "conv_b", selection: onOpus })
    selection.enter()
    expect(selection.wire()).toEqual({ model: "anthropic/opus", modelVariant: "high", agent: "plan" })

    state.open = conversation({ id: "conv_c" })
    selection.enter()
    expect(selection.wire()).toEqual({ model: "openai/gpt-5.5", modelVariant: "low", agent: "build" })
  })

  it("names what is gone, and stops once a prompt takes what stood in for it", async () => {
    const { state, prefs, selection, post } = makeSelection()
    await prefs.setModel("openai", "gpt-5.5", "low")
    state.models = [GPT]
    state.open = conversation({ selection: onOpus })
    selection.enter()
    expect(selection.wire()).toEqual({ model: "openai/gpt-5.5", modelVariant: "low", agent: "plan", unavailable: { model: "anthropic/opus" } })

    post.mockClear()
    selection.remember()
    expect(state.open.selection).toEqual({ modelProviderID: "openai", modelID: "gpt-5.5", modelVariant: "low", agent: "plan" })
    expect(selection.wire().unavailable).toBeUndefined()
    expect(post).toHaveBeenCalledTimes(1)
  })

  it("posts a note that changed under an unchanged selection, and nothing when neither changed", async () => {
    const { state, prefs, selection, post } = makeSelection()
    await prefs.setModel("openai", "gpt-5.5", "low")
    selection.enter()
    state.models = [GPT]
    post.mockClear()
    // What stands in for this conversation's model is what was in force already.
    state.open = conversation({ id: "conv_b", selection: { modelProviderID: "anthropic", modelID: "opus" } })
    selection.enter()
    expect(post).toHaveBeenCalledTimes(1)
    selection.enter()
    expect(post).toHaveBeenCalledTimes(1)
  })

  it("puts a conversation's own model back in force when the server lists it again", async () => {
    const { state, prefs, selection } = makeSelection()
    await prefs.setModel("openai", "gpt-5.5", "low")
    state.models = [GPT]
    state.open = conversation({ id: "conv_b", selection: onOpus })
    selection.enter()
    expect(selection.wire().model).toBe("openai/gpt-5.5")

    state.models = [OPUS, GPT]
    selection.enter()
    expect(selection.wire()).toEqual({ model: "anthropic/opus", modelVariant: "high", agent: "plan" })
  })
})
