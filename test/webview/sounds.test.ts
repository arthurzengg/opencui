import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// What the player asks of the browser's audio, kept so a test can read it.
class Param {
  value = 0
  ramps: Array<[string, number, number]> = []
  setValueAtTime(value: number, at: number) { this.ramps.push(["set", value, at]) }
  linearRampToValueAtTime(value: number, at: number) { this.ramps.push(["linear", value, at]) }
  exponentialRampToValueAtTime(value: number, at: number) { this.ramps.push(["exponential", value, at]) }
}
class Gain {
  gain = new Param()
  to?: unknown
  disconnected = false
  connect(to: unknown) { this.to = to }
  disconnect() { this.disconnected = true }
}
class Oscillator {
  type = "sine"
  frequency = new Param()
  startsAt = -1
  stopsAt = -1
  to?: unknown
  onended?: () => void
  connect(to: unknown) { this.to = to }
  start(at: number) { this.startsAt = at }
  stop(at: number) { this.stopsAt = at }
}
class FakeAudio {
  static made: FakeAudio[] = []
  static startsAs: "running" | "suspended" = "running"
  /** Whether a suspended context may start when asked to: a page may once its viewer has clicked or typed in it. */
  static allowed = true
  state = FakeAudio.startsAs
  currentTime = 10
  destination = { is: "the output" }
  gains: Gain[] = []
  oscillators: Oscillator[] = []
  constructor() { FakeAudio.made.push(this) }
  resume() {
    if (!FakeAudio.allowed) return new Promise<void>(() => {})
    this.state = "running"
    return Promise.resolve()
  }
  createGain() { const gain = new Gain(); this.gains.push(gain); return gain }
  createOscillator() { const oscillator = new Oscillator(); this.oscillators.push(oscillator); return oscillator }
}

describe("the sounds the panel makes (#874)", () => {
  // The player keeps one audio context for the page: each test gets the module anew.
  const load = () => import("../../webview/src/sounds")
  const audio = () => FakeAudio.made[0]!

  beforeEach(() => {
    vi.resetModules()
    FakeAudio.made = []
    FakeAudio.startsAs = "running"
    FakeAudio.allowed = true
    vi.stubGlobal("AudioContext", FakeAudio)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("plays each tone of a sound on the audio clock, for as long as it rings", async () => {
    const { playSounds, SOUNDS } = await load()
    expect(await playSounds(["permission"], 1)).toBe(true)
    const [first, second] = SOUNDS.permission
    expect(audio().oscillators.map((tone) => [tone.frequency.value, +tone.startsAt.toFixed(3), +tone.stopsAt.toFixed(3)])).toEqual([
      [first!.hz, 10.02, +(10.02 + first!.rings).toFixed(3)],
      [second!.hz, +(10.02 + second!.at).toFixed(3), +(10.02 + second!.at + second!.rings).toFixed(3)],
    ])
    // Each tone swells from nothing and dies away by its end: a tone cut at full strength clicks.
    const envelope = audio().oscillators[0]!.to as Gain
    expect(envelope.gain.ramps.map(([kind, value]) => [kind, value])).toEqual([["set", 0], ["linear", 0.5], ["exponential", 0.0001]])
    expect(envelope.gain.ramps.at(-1)![2]).toBeCloseTo(10.02 + first!.rings)
  })

  it("plays several one after another, with a pause between", async () => {
    const { playSounds, SOUNDS, soundLength } = await load()
    await playSounds(["permission", "done"], 1)
    const done = audio().oscillators[SOUNDS.permission.length]!
    expect(done.frequency.value).toBe(SOUNDS.done[0]!.hz)
    expect(done.startsAt).toBeCloseTo(10.02 + soundLength("permission") + 0.2)
  })

  it("is as loud as it is told to be, never past its own limit, and silent at zero", async () => {
    const { playSounds } = await load()
    const loudness = async (volume: number) => {
      await playSounds(["done"], volume)
      const out = audio().gains.findLast((gain) => gain.to === audio().destination)!
      return +out.gain.value.toFixed(3)
    }
    expect([await loudness(1), await loudness(0.5), await loudness(0), await loudness(7)]).toEqual([0.6, 0.3, 0, 0.6])
  })

  it("gives a failure its own tone, and lets go of the output once the last tone has ended", async () => {
    const { playSounds } = await load()
    await playSounds(["failed"], 1)
    // The failure's tones are the duller ones.
    expect(audio().oscillators.map((tone) => tone.type)).toEqual(["triangle", "triangle"])
    const out = audio().gains.find((gain) => gain.to === audio().destination)!
    const last = audio().oscillators.reduce((a, b) => (b.stopsAt > a.stopsAt ? b : a))
    expect(out.disconnected).toBe(false)
    last.onended!()
    expect(out.disconnected).toBe(true)
  })

  it("answers no where the page has no audio", async () => {
    vi.unstubAllGlobals()
    const { playSounds } = await load()
    expect(await playSounds(["done"], 1)).toBe(false)
  })

  // A webview may make sound only once its viewer has clicked or typed in it.
  it("answers no while the page may not play yet, and plays once it may", async () => {
    vi.useFakeTimers()
    FakeAudio.startsAs = "suspended"
    FakeAudio.allowed = false
    const { playSounds } = await load()
    const asked = playSounds(["done"], 1)
    await vi.advanceTimersByTimeAsync(300)
    expect(await asked).toBe(false)
    expect(audio().oscillators).toEqual([])

    FakeAudio.allowed = true
    expect(await playSounds(["done"], 1)).toBe(true)
    expect(FakeAudio.made).toHaveLength(1)
    expect(audio().oscillators.length).toBeGreaterThan(0)
  })

  it("has a request rise and a failure fall, and no sound as long as a second", async () => {
    const { SOUNDS, soundLength } = await load()
    const pitches = (name: keyof typeof SOUNDS) => SOUNDS[name].map((tone) => tone.hz)
    const rising = (list: number[]) => list.every((hz, i) => i === 0 || hz > list[i - 1]!)
    expect(rising(pitches("permission"))).toBe(true)
    expect(rising(pitches("question"))).toBe(true)
    expect(rising(pitches("failed").reverse())).toBe(true)
    expect(new Set(Object.values(SOUNDS).map((tones) => tones.map((tone) => tone.hz).join())).size).toBe(4)
    for (const name of Object.keys(SOUNDS) as Array<keyof typeof SOUNDS>) expect(soundLength(name)).toBeLessThan(1)
  })
})
