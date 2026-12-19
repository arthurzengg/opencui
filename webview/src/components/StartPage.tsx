import type { MouseEvent, ReactNode } from "react"
import { handOff } from "../start-motion"

/**
 * One thing the panel does, in a line. The two that name a key follow the
 * manifest's bindings, Cmd on macOS and Ctrl elsewhere (pinned by test).
 */
export function startLines(mod: string): ReactNode[] {
  return [
    "Changes land in your editor. Keep or undo each one there.",
    <>
      A past chat can be mentioned with <kbd>@</kbd>, the same as a file.
    </>,
    "Keep typing while it works. Your next prompt waits its turn.",
    "Click a prompt you sent to change it and run it again.",
    "Hover a reply's cost to see the tokens behind it.",
    <>
      <kbd>Esc</kbd> stops a turn. Retry sends the same prompt again.
    </>,
    "A subagent is one row in the reply. Open it to see its steps.",
    <>
      <kbd>{mod}</kbd>
      <kbd>K</kbd> in the editor edits the selection in place.
    </>,
    <>
      <kbd>{mod}</kbd>
      <kbd>L</kbd> brings you back to this panel.
    </>,
  ]
}

/** A conversation keeps its line for as long as it is empty. */
export function startLineIndex(conversationID: string, count: number): number {
  let hash = 0
  for (const ch of conversationID) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return hash % count
}

/**
 * What a new conversation shows under its composer: the panel's mark, its
 * name, and one line about what it does. It is the conversation's
 * placeholder: the stylesheet shows it while the composer's own placeholder
 * shows, and `covered` hides it under a header popover. Only the mark takes a
 * click: it puts the cursor in the composer (#860).
 */
export function StartPage({ conversationID, covered }: { conversationID: string; covered: boolean }) {
  const lines = startLines(/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl")
  const pickUp = (event: MouseEvent<HTMLElement>) => {
    if (event.button !== 0) return
    // The press would take the cursor from the composer on its way to the click.
    event.preventDefault()
    // The composer the stylesheet reads to show this page.
    const composer = event.currentTarget.closest(".app")?.querySelector<HTMLTextAreaElement>(".promptbox--top textarea")
    if (composer) handOff(event.currentTarget, composer)
  }
  return (
    <div className={covered ? "start-page is-covered" : "start-page"}>
      <div className="start-page-body">
        {/* The extension's icon: a window, its side bar, and the block in the editor.
            Not a tab stop: its one job is to move the cursor to the next one. */}
        <span className="start-mark-hit" aria-hidden="true" onMouseDown={pickUp}>
          <svg className="start-mark" viewBox="0 0 24 24">
            {/* A path one unit long is drawn by one dash as it arrives. */}
            <rect className="start-mark-frame" pathLength={1} x="3" y="4" width="18" height="16" rx="3" />
            <path className="start-mark-frame start-mark-divider" pathLength={1} d="M9.5 4v16" />
            {/* The block's place, drawn while the composer has the cursor. */}
            <rect className="start-mark-ghost" x="13.27" y="10.77" width="3.46" height="4.96" rx="0.55" />
            <rect className="start-mark-block" x="13" y="10.5" width="4" height="5.5" rx="0.8" />
          </svg>
        </span>
        <div className="start-name">OpenCUI</div>
        <div className="start-line">{lines[startLineIndex(conversationID, lines.length)]}</div>
      </div>
    </div>
  )
}
