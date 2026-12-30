import type { SoundName } from "./protocol"

/** One tone of a sound: when it starts within the sound, its pitch, and how long it rings, in seconds. */
type Tone = { at: number; hz: number; rings: number; wave?: OscillatorType }

/**
 * The sounds (#874), each a few tones made here. No audio file is loaded, so
 * the page's content policy needs no media source. A request rises, the end
 * of a turn is one chord, a failure falls.
 */
export const SOUNDS: Record<SoundName, Tone[]> = {
  permission: [
    { at: 0, hz: 659.25, rings: 0.18 },
    { at: 0.13, hz: 880, rings: 0.32 },
  ],
  question: [
    { at: 0, hz: 587.33, rings: 0.16 },
    { at: 0.11, hz: 739.99, rings: 0.16 },
    { at: 0.22, hz: 880, rings: 0.32 },
  ],
  done: [
    { at: 0, hz: 523.25, rings: 0.5 },
    { at: 0.04, hz: 783.99, rings: 0.5 },
  ],
  failed: [
    { at: 0, hz: 329.63, rings: 0.22, wave: "triangle" },
    { at: 0.17, hz: 261.63, rings: 0.4, wave: "triangle" },
  ],
}

const ATTACK = 0.008
/** A tone's loudest, so two that ring together stay within the output's range. */
const TONE_PEAK = 0.5
/** The output at full volume. Short of the range's end: tones this plain turn harsh before it. */
const LOUDEST = 0.6
/** The silence between two sounds played in a row. */
const BETWEEN = 0.2
const LEAD = 0.02
const RESUME_WAIT_MS = 300
/** How long the audio stays open after its last sound: the output is still playing what it was given. */
const REST_AFTER_MS = 1000
/** What lets a page start its audio: a mouse button going down, a pen or finger lifting, a key going down. */
const GESTURES = ["pointerdown", "pointerup", "keydown"] as const

export function soundLength(name: SoundName): number {
  return Math.max(...SOUNDS[name].map((tone) => tone.at + tone.rings))
}

let context: AudioContext | undefined
/** The context has run once. The browser keeps that leave with the context: it may start again at any time. */
let started = false
let listening = false
/** Sounds playing or about to: the context is not paused under them. */
let held = 0
let rest: ReturnType<typeof setTimeout> | undefined

/** Pauses the context once nothing plays, so the panel keeps no audio output open between two sounds. */
function letGo() {
  held -= 1
  if (held > 0) return
  clearTimeout(rest)
  rest = setTimeout(() => {
    if (held === 0 && context?.state === "running") void context.suspend()
  }, REST_AFTER_MS)
}

/** Starts the context if it may start, and answers whether it runs. */
async function wake(audio: AudioContext): Promise<boolean> {
  // A context that is not allowed to start leaves this promise unsettled.
  if (audio.state !== "running") await Promise.race([audio.resume().catch(() => {}), new Promise((resolve) => setTimeout(resolve, RESUME_WAIT_MS))])
  if (audio.state !== "running") return false
  started = true
  readySounds(false)
  return true
}

function onGesture() {
  context ??= new AudioContext()
  held += 1
  void wake(context).then(letGo)
}

/**
 * While `wanted`, starts the page's audio at the viewer's next click or key
 * press and pauses it, so that a sound due later can play.
 *
 * A page may start audio only within seconds of a click or key press in it,
 * and a turn ends long after the Enter that began it: audio first made for
 * that sound never starts, and every sound of the window is lost (#890).
 * Audio that has started once may start again at any time.
 */
export function readySounds(wanted: boolean) {
  if (typeof AudioContext === "undefined") return
  const listen = wanted && !started
  if (listen === listening) return
  listening = listen
  for (const gesture of GESTURES) {
    if (listen) window.addEventListener(gesture, onGesture, true)
    else window.removeEventListener(gesture, onGesture, true)
  }
}

/**
 * Plays the sounds one after another, `volume` from 0 to 1, and answers
 * whether it could. A page may make sound only once its audio has started
 * at a click or key press of its viewer (`readySounds`); until then the
 * answer is no.
 *
 * The tones are scheduled on the audio clock, which keeps time while the
 * panel is hidden. The page's timers do not: they run once a second there.
 */
export async function playSounds(names: SoundName[], volume: number): Promise<boolean> {
  if (typeof AudioContext === "undefined") return false
  context ??= new AudioContext()
  const audio = context
  held += 1
  if (!(await wake(audio))) {
    letGo()
    // Only a test reaches here with the sounds off, and it tells the user to click: that click starts the audio.
    readySounds(true)
    return false
  }
  const out = audio.createGain()
  out.gain.value = Math.min(1, Math.max(0, volume)) * LOUDEST
  out.connect(audio.destination)
  let start = audio.currentTime + LEAD
  let last: { ends: number; tone: OscillatorNode } | undefined
  for (const name of names) {
    for (const tone of SOUNDS[name]) {
      const begins = start + tone.at
      const ends = begins + tone.rings
      const oscillator = audio.createOscillator()
      oscillator.type = tone.wave ?? "sine"
      oscillator.frequency.value = tone.hz
      const envelope = audio.createGain()
      envelope.gain.setValueAtTime(0, begins)
      envelope.gain.linearRampToValueAtTime(TONE_PEAK, begins + ATTACK)
      envelope.gain.exponentialRampToValueAtTime(0.0001, ends)
      oscillator.connect(envelope)
      envelope.connect(out)
      oscillator.start(begins)
      oscillator.stop(ends)
      if (!last || ends > last.ends) last = { ends, tone: oscillator }
    }
    start += soundLength(name) + BETWEEN
  }
  if (last) {
    last.tone.onended = () => {
      out.disconnect()
      letGo()
    }
  } else letGo()
  return true
}
