import * as vscode from "vscode"
import type { ChatMessage, Outbound, SoundName } from "../protocol"

export const TEST_SOUNDS = "opencui.sounds.test"
export const SOUNDS_ENABLED = "opencui.sounds.enabled"
/** Every sound, in the order the test plays them. */
export const SOUND_NAMES: SoundName[] = ["permission", "question", "done", "failed"]

/** Requests that arrive together make one sound: several agents can ask at once. */
const REQUEST_GAP_MS = 1000
const DEFAULT_VOLUME = 50

/** The set volume, 0 to 1. */
function volume(config: vscode.WorkspaceConfiguration): number {
  const set = config.get<number>("sounds.volume")
  const percent = typeof set === "number" && Number.isFinite(set) ? set : DEFAULT_VOLUME
  return Math.min(100, Math.max(0, percent)) / 100
}

/**
 * How loud to play a sound, 0 to 1, or undefined when the user has not asked
 * for it: sounds are off until turned on, each has a switch of its own, and
 * they can be kept for when the user is `away` from the panel.
 */
export function soundVolume(name: SoundName, away: boolean): number | undefined {
  const config = vscode.workspace.getConfiguration("opencui")
  if (config.get<boolean>("sounds.enabled") !== true) return undefined
  if (config.get<string>("sounds.when") === "away" && !away) return undefined
  if (config.get<boolean>(`sounds.events.${name}`) === false) return undefined
  return volume(config)
}

/** Whether the turn that ended with this message failed. A reply the user stopped did not. */
export function turnFailed(last: ChatMessage | undefined): boolean {
  return !!last?.error && !last.stopped && !/^aborted$/i.test(last.error)
}

/**
 * The sounds that tell the user opencode wants them (#874). This side
 * decides whether one is due; the webview makes it.
 *
 * `canPlay`: the panel's view exists. `away`: the user is not looking at it.
 */
export class Sounds {
  private lastRequestAt = 0

  constructor(private readonly deps: { post: (msg: Outbound) => void; canPlay: () => boolean; away: () => boolean }) {}

  play(name: SoundName) {
    const loud = soundVolume(name, this.deps.away())
    if (loud === undefined) return
    // A turn ends once, and a queued turn can end within the second: its
    // end is not one of a burst.
    if (name === "permission" || name === "question") {
      const now = Date.now()
      if (now - this.lastRequestAt < REQUEST_GAP_MS) return
      this.lastRequestAt = now
    }
    this.deps.post({ type: "sound", sounds: [name], volume: loud })
  }

  /**
   * Tells the panel whether the sounds are on, when it opens and when the
   * setting changes. A webview may start its audio only within seconds of a
   * click or key press in it, and a turn ends long after the Enter that
   * began it: the panel has to start its audio before the first sound is due.
   */
  announce() {
    this.deps.post({ type: "soundsEnabled", enabled: vscode.workspace.getConfiguration("opencui").get<boolean>("sounds.enabled") === true })
  }

  /** Plays every sound once at the set volume, whatever else is set: this is how they are heard before they are turned on. */
  test() {
    if (!this.deps.canPlay()) {
      this.blocked()
      return
    }
    this.deps.post({ type: "sound", sounds: SOUND_NAMES, volume: volume(vscode.workspace.getConfiguration("opencui")), test: true })
  }

  /**
   * The panel could not play a test: a webview makes no sound before its
   * first click or key. What to do comes first: a notification shows one
   * line of its text until it is opened.
   */
  blocked() {
    void vscode.window.showInformationMessage("Click once in the OpenCode Panel, then run the test again. A panel can make no sound before its first click or key press in a window.")
  }
}
