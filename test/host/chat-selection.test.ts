import { readFileSync } from "node:fs"
import { describe, it, expect, vi } from "vitest"
import * as vscode from "vscode"
import type { SessionMessageInfo } from "@opencode/client/promise"
import { mapMessages } from "../../src/backend/v2/map"
import { ChatSelection, resolveSelection, transcriptSelection } from "../../src/chat/chat-selection"
import type { SavedConversation } from "../../src/chat/conversation-store"
import type { ServerMessageItem } from "../../src/chat/import-session"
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

// What a session's messages say it ran on, recorded from 1.18.30 and 2.6.7
// with a stand-in model: `chosen` is one prompt naming a model with an effort
// and an agent, `otherModel` adds one naming another model and nothing else,
// `plain` is a session only ever prompted with nothing named.
type Recorded<T> = { chosen: T[]; otherModel: T[]; plain: T[] }
const recorded = JSON.parse(readFileSync(new URL("./recorded/session-selection.json", import.meta.url), "utf8")) as {
  v1: Recorded<ServerMessageItem>
  v2: Recorded<SessionMessageInfo>
}
// A 2.x server lists its log newest first; the adapter hands it on oldest first.
const listed2 = (log: SessionMessageInfo[]) => mapMessages("ses", "/ws", [...log].reverse()) as ServerMessageItem[]
const STUB_V = { providerID: "stub", modelID: "stub-v", variants: ["low", "high"] }
const MODELS_1 = [{ providerID: "stub", modelID: "stub-model", variants: [] }, STUB_V]
const MODELS_2 = [{ providerID: "stub", modelID: "stub-1", variants: ["low", "medium", "high"] }, STUB_V]

describe("transcriptSelection (#887)", () => {
  it("reads what a 1.x session's newest reply ran on, as the server resolved it", () => {
    expect(transcriptSelection(recorded.v1.chosen, MODELS_1, AGENTS)).toEqual({
      modelProviderID: "stub",
      modelID: "stub-v",
      modelVariant: "high",
      agent: "plan",
    })
    const defaults = { modelProviderID: "stub", modelID: "stub-model", modelVariant: undefined, agent: "build" }
    expect(transcriptSelection(recorded.v1.otherModel, MODELS_1, AGENTS)).toEqual(defaults)
    expect(transcriptSelection(recorded.v1.plain, MODELS_1, AGENTS)).toEqual(defaults)
  })

  it("reads a 2.x session's, with no effort for a model the session was switched to with none", () => {
    expect(transcriptSelection(listed2(recorded.v2.chosen), MODELS_2, AGENTS)).toEqual({
      modelProviderID: "stub",
      modelID: "stub-v",
      modelVariant: "high",
      agent: "plan",
    })
    // A 2.x session keeps its agent when a prompt names none.
    expect(transcriptSelection(listed2(recorded.v2.otherModel), MODELS_2, AGENTS)).toEqual({
      modelProviderID: "stub",
      modelID: "stub-1",
      modelVariant: undefined,
      agent: "plan",
    })
    expect(transcriptSelection(listed2(recorded.v2.plain), MODELS_2, AGENTS)).toMatchObject({ modelID: "stub-1", agent: "build" })
  })

  it("passes over a reply whose agent the picker does not list", () => {
    // With `build` gone from the picker, the reply before it is the newest that counts.
    expect(transcriptSelection(recorded.v1.otherModel, MODELS_1, [{ name: "plan" }])).toMatchObject({ modelID: "stub-v", agent: "plan" })
    expect(transcriptSelection(recorded.v1.plain, MODELS_1, [{ name: "plan" }])).toBeUndefined()
  })

  it("keeps an effort only where the model lists it, and the model even where the server no longer does", () => {
    const withoutHigh = [{ ...STUB_V, variants: ["low"] }]
    expect(transcriptSelection(recorded.v1.chosen, withoutHigh, AGENTS)).toMatchObject({ modelID: "stub-v", modelVariant: undefined })
    expect(transcriptSelection(recorded.v1.chosen, [MODELS_1[0]!], AGENTS)).toMatchObject({ modelID: "stub-v", modelVariant: undefined })
  })
})

function makeMemento() {
  const store = new Map<string, unknown>()
  return {
    keys: () => [...store.keys()],
    get: (key: string, fallback?: unknown) => (store.has(key) ? store.get(key) : fallback),
    update: async (key: string, value: unknown) => void store.set(key, value),
  } as unknown as vscode.Memento
}

function conversation(over: Partial<SavedConversation> = {}): SavedConversation {
  return { id: "conv_a", title: "A", createdAt: 1, updatedAt: 1, messages: [], ...over }
}

/** The selection of one open conversation at a time, over the real preferences. */
function makeSelection(open: SavedConversation = conversation()) {
  const state = {
    open,
    messages: 0,
    models: [OPUS, SONNET, GPT] as ModelInfo[] | undefined,
    agents: AGENTS as typeof AGENTS | undefined,
    /** What the server lists for the open conversation's session; `undefined` fails the read. */
    transcript: [] as ServerMessageItem[] | undefined,
    /** Set to keep the server's answer back until the test lets it go. */
    held: undefined as Promise<void> | undefined,
  }
  const memento = makeMemento()
  const prefs = new Preferences(memento)
  const post = vi.fn()
  const schedulePersist = vi.fn()
  const readTranscript = vi.fn(async () => {
    const answer = state.transcript
    await state.held
    return answer
  })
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
    readTranscript,
    post,
  })
  prefs.onPick(() => selection.picked())
  return { state, memento, prefs, post, schedulePersist, selection, readTranscript }
}
/** The read's answer, and whatever was waiting on it, has been dealt with. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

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

  it("follows the last pick itself until then, and its own choice after, whatever is stored as the last pick", async () => {
    const { state, memento, prefs, selection } = makeSelection()
    await prefs.setModel("anthropic", "opus", "high")
    selection.enter()
    // The last pick changes without a pick here: the stored value is what is followed, not a copy taken on entry.
    await new Preferences(memento).setModel("openai", "gpt-5.5", "low")
    expect(selection.wire().model).toBe("openai/gpt-5.5")

    selection.remember()
    await new Preferences(memento).setModel("anthropic", "sonnet", "low")
    expect(selection.wire().model).toBe("openai/gpt-5.5")
    expect(state.open.selection).toMatchObject({ modelID: "gpt-5.5" })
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

  // A conversation from before its choice was kept, or a session another
  // client made: the server's transcript says what it ran on.
  it("gives a conversation with no choice of its own what its session last ran on, once the lists are known", async () => {
    const { state, selection, readTranscript, schedulePersist } = makeSelection(conversation({ sessionID: "ses_1" }))
    state.transcript = recorded.v1.chosen
    // Which agents are the picker's and which efforts a model has is not known yet:
    // nothing has been listed, or a 2.x server's first answer lists no model.
    for (const models of [undefined, []]) {
      state.models = models
      selection.enter()
      await settled()
    }
    expect(readTranscript).not.toHaveBeenCalled()

    state.models = MODELS_1
    selection.enter()
    await settled()
    const ran = { modelProviderID: "stub", modelID: "stub-v", modelVariant: "high", agent: "plan" }
    expect(state.open.selection).toEqual(ran)
    expect(selection.wire()).toEqual({ model: "stub/stub-v", modelVariant: "high", agent: "plan" })
    expect(schedulePersist).toHaveBeenCalledTimes(1)

    // Each conversation is read once: one whose transcript names nothing is not asked about again.
    state.open = conversation({ id: "conv_b", sessionID: "ses_2" })
    state.transcript = []
    selection.enter()
    selection.enter()
    await settled()
    expect(readTranscript).toHaveBeenCalledTimes(2)
    expect(state.open.selection).toBeUndefined()
  })

  it("leaves alone a conversation that was left, or given a choice, while the server answered", async () => {
    const { state, prefs, selection } = makeSelection(conversation({ sessionID: "ses_1" }))
    state.models = MODELS_1
    state.transcript = recorded.v1.chosen
    state.messages = 2
    let answer = () => {}
    const hold = () => {
      state.held = new Promise((resolve) => (answer = resolve))
    }

    hold()
    selection.enter()
    await prefs.setAgent("build")
    answer()
    await settled()
    expect(state.open.selection).toEqual({ modelProviderID: undefined, modelID: undefined, modelVariant: undefined, agent: "build" })

    const other = conversation({ id: "conv_b", sessionID: "ses_2" })
    state.open = other
    hold()
    selection.enter()
    state.open = conversation({ id: "conv_c" })
    answer()
    await settled()
    expect(state.open.selection).toBeUndefined()
    expect(other.selection).toBeUndefined()
  })

  it("asks again the next time a conversation is entered after a read that failed", async () => {
    const { state, selection, readTranscript } = makeSelection(conversation({ sessionID: "ses_1" }))
    state.models = MODELS_1
    state.transcript = undefined
    selection.enter()
    await settled()
    expect(state.open.selection).toBeUndefined()

    state.transcript = recorded.v1.chosen
    selection.enter()
    await settled()
    expect(readTranscript).toHaveBeenCalledTimes(2)
    expect(state.open.selection).toMatchObject({ modelID: "stub-v" })
  })
})
