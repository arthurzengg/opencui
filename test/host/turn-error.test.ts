import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { carriesStack, sessionErrorText, unlistedModelNote } from "../../src/chat/turn-error"

type Refusal = { events: Array<{ type: string; properties: { error?: { data?: { message?: string } } } }> }
const recorded = JSON.parse(readFileSync(new URL("./recorded/refused-prompt.json", import.meta.url), "utf8")) as {
  v1: { model: Refusal; agent: Refusal }
  v2: { model: Refusal; agent: Refusal }
}
const said = (refusal: Refusal) => refusal.events.flatMap((event) => (event.type === "session.error" ? [event.properties.error!.data!.message!] : []))

const chosen = { modelProviderID: "openai", modelID: "gpt-5.5" }
const listed = [{ providerID: "anthropic", modelID: "claude-sonnet-5-5" }]

describe("what a server says about a turn it could not run (#831)", () => {
  it("reads as one line, whether or not it came with the thrown error's class and stack", () => {
    const [words, thrown] = said(recorded.v1.model)
    expect(carriesStack(words!)).toBe(false)
    expect(carriesStack(thrown!)).toBe(true)
    expect(sessionErrorText(words!)).toBe("Model not found: openai/gpt-5.5. Did you mean: gpt-5.5, gpt-5.5-pro, gpt-5.5-fast?")
    expect(sessionErrorText(thrown!)).toBe(sessionErrorText(words!))
  })

  it("names a chosen model the server does not list, in either server line's wording", () => {
    const note = "openai/gpt-5.5 is not available on this opencode server. Pick another model and send again."
    expect(unlistedModelNote(said(recorded.v1.model)[0]!, chosen, listed)).toBe(note)
    expect(unlistedModelNote(said(recorded.v2.model)[0]!, chosen, listed)).toBe(note)
  })

  it("leaves the server's words when they are not about that model, or the list is not known", () => {
    const words = said(recorded.v1.model)[0]!
    expect(unlistedModelNote(said(recorded.v1.agent)[0]!, chosen, listed)).toBeUndefined()
    expect(unlistedModelNote(words, chosen, [...listed, { providerID: "openai", modelID: "gpt-5.5" }])).toBeUndefined()
    expect(unlistedModelNote(words, chosen, undefined)).toBeUndefined()
    expect(unlistedModelNote(words, {}, listed)).toBeUndefined()
  })
})
