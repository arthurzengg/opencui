import type { Selection } from "../protocol"
import { formatAgent, formatModel } from "./StatusBar"

/** What the conversation last ran on that is gone, and what its next prompt runs on instead (#887). */
export function selectionNote(selection: Selection): string | undefined {
  const gone = selection.unavailable
  if (!gone) return undefined
  const lost: string[] = []
  const next: string[] = []
  if (gone.model) {
    lost.push(formatModel(gone.model))
    next.push(selection.model ? formatModel(selection.model) : "opencode's default model")
  } else if (gone.modelVariant) {
    lost.push(`${gone.modelVariant} effort for ${selection.model ? formatModel(selection.model) : "the model"}`)
    next.push("the model's default effort")
  }
  if (gone.agent) {
    lost.push(`the ${formatAgent(gone.agent)} agent`)
    next.push(selection.agent ? `the ${formatAgent(selection.agent)} agent` : "the default agent")
  }
  if (lost.length === 0) return undefined
  const subject = lost.join(" and ")
  const verb = lost.length > 1 ? "are" : "is"
  return `${subject.charAt(0).toUpperCase()}${subject.slice(1)} ${verb} no longer available. The next prompt uses ${next.join(" with ")}.`
}

/**
 * A line in the dock, on the queued rows' card: it is a surface of the dock
 * already, with its entrance and its glass.
 */
export function SelectionNote({ selection, onChange }: { selection: Selection; onChange: () => void }) {
  const text = selectionNote(selection)
  if (!text) return null
  return (
    <div className="queued-messages selection-note" role="status">
      <div className="queued-row">
        <span className="codicon codicon-info" aria-hidden="true" />
        <span className="selection-note-text">{text}</span>
        <button type="button" className="selection-note-action" onClick={onChange}>
          Change
        </button>
      </div>
    </div>
  )
}
