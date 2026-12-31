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
// The browser's rule, as measured in a VS Code window: a context starts for
// the first time only while its viewer has just clicked or typed in the
// page, and one that has started may be paused and started again at any time.
class FakeAudio {
  static made: FakeAudio[] = []
  /** Whether the viewer has just clicked or typed in the page. */
  static gesture = true
  mayStart = FakeAudio.gesture
  state: "running" | "suspended" = FakeAudio.gesture ? "running" : "suspended"
  resumes = 0
  suspends = 0
  currentTime = 10
  destination = { is: "the output" }
  gains: Gain[] = []
  oscillators: Oscillator[] = []
  constructor() { FakeAudio.made.push(this) }
  resume() {
    this.resumes += 1
    if (FakeAudio.gesture) this.mayStart = true
    if (!this.mayStart) return new Promise<void>(() => {})
    this.state = "running"
    return Promise.resolve()
  }
  suspend() {
    this.suspends += 1
    this.state = "suspended"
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
    FakeAudio.gesture = true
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
    FakeAudio.gesture = false
    const { playSounds } = await load()
    const asked = playSounds(["done"], 1)
    await vi.advanceTimersByTimeAsync(300)
    expect(await asked).toBe(false)
    expect(audio().oscillators).toEqual([])

    FakeAudio.gesture = true
    expect(await playSounds(["done"], 1)).toBe(true)
    expect(FakeAudio.made).toHaveLength(1)
    expect(audio().oscillators.length).toBeGreaterThan(0)
  })

  // A turn ends long after the Enter that sent it, and a page may start its
  // audio only within seconds of a click or key press: audio first made for
  // the turn's end never starts, and a new window stayed silent (#890).
  describe("its audio, started ahead of the first sound", () => {
    /** A click or key press in the page, and whether the browser counts it as one. */
    const press = (type: string, counts = true) => {
      FakeAudio.gesture = counts
      window.dispatchEvent(new Event(type))
      FakeAudio.gesture = false
    }
    /** The tone a sound ends with, of the sound played last. */
    const lastTone = () => audio().oscillators.at(-1)!

    beforeEach(() => {
      vi.useFakeTimers()
      FakeAudio.gesture = false
    })

    it("plays a sound due a minute after the last key press, the sounds having been on at that key press", async () => {
      const { playSounds, readySounds } = await load()
      readySounds(true)
      expect(FakeAudio.made).toEqual([])
      press("keydown")
      await vi.advanceTimersByTimeAsync(60_000)
      // Paused meanwhile: the panel keeps no audio output open while it waits.
      expect(audio().state).toBe("suspended")
      expect(await playSounds(["done"], 1)).toBe(true)
      expect(FakeAudio.made).toHaveLength(1)
      expect(audio().oscillators).toHaveLength(2)
    })

    it("leaves the page's audio alone while the sounds are off", async () => {
      const { readySounds } = await load()
      press("keydown")
      readySounds(true)
      readySounds(false)
      press("pointerdown")
      press("keydown")
      expect(FakeAudio.made).toEqual([])
    })

    it("waits for a press that counts, and listens no longer once the audio has started", async () => {
      const { readySounds } = await load()
      readySounds(true)
      // Escape is a key press the browser does not count.
      press("keydown", false)
      await vi.advanceTimersByTimeAsync(300)
      expect(audio().state).toBe("suspended")
      // A pen or a finger counts when it lifts.
      press("pointerup")
      await vi.advanceTimersByTimeAsync(0)
      expect(audio().state).toBe("running")
      await vi.advanceTimersByTimeAsync(1000)
      expect(audio().state).toBe("suspended")
      const asked = audio().resumes
      press("pointerdown")
      // The sounds turned off and on again in Settings.
      readySounds(false)
      readySounds(true)
      press("keydown")
      expect(audio().resumes).toBe(asked)
      expect(FakeAudio.made).toHaveLength(1)
    })

    it("pauses the audio a second after its last sound, and never under one", async () => {
      FakeAudio.gesture = true
      const { playSounds } = await load()
      await playSounds(["permission"], 1)
      const first = lastTone()
      await playSounds(["done"], 1)
      const second = lastTone()
      // The first has ended and the second still rings.
      first.onended!()
      await vi.advanceTimersByTimeAsync(5000)
      expect(audio().state).toBe("running")
      second.onended!()
      await vi.advanceTimersByTimeAsync(999)
      expect(audio().state).toBe("running")
      // A sound that comes within that second gets a second of its own.
      await playSounds(["failed"], 1)
      lastTone().onended!()
      await vi.advanceTimersByTimeAsync(999)
      expect(audio().state).toBe("running")
      await vi.advanceTimersByTimeAsync(1)
      expect(audio().state).toBe("suspended")
      expect(audio().suspends).toBe(1)
    })

    // The sounds are off, so nothing has started the audio; the test's notice says to click and run it again.
    it("has the next click start the audio once a test could not play, however long after it the test is run again", async () => {
      const { playSounds } = await load()
      const asked = playSounds(["done"], 1)
      await vi.advanceTimersByTimeAsync(300)
      expect(await asked).toBe(false)
      press("pointerdown")
      await vi.advanceTimersByTimeAsync(8000)
      expect(await playSounds(["done"], 1)).toBe(true)
    })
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
