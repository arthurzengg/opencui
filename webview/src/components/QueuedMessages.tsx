import type { QueuedMessage } from "../hooks/useChatState"
import { MentionBook } from "../mention-pills"

type Props = {
  queued: QueuedMessage[]
  onRemove: (id: string) => void
}

/**
 * Messages typed while a turn was running, waiting to auto-send on the next
 * session idle. Rendered inside the bottom dock just above the composer so
 * the dock's ResizeObserver reserves scroll padding for it automatically.
 */
export function QueuedMessages({ queued, onRemove }: Props) {
  if (queued.length === 0) return null
  return (
    <div className="queued-messages" role="list" aria-label="Queued messages">
      {queued.map((q) => (
        <div className="queued-row" role="listitem" key={q.id} title={q.text}>
          <span className="queued-badge">Queued</span>
          <span className="queued-text">{queuedLabel(q)}</span>
          <button
            type="button"
            className="queued-remove"
            aria-label="Remove queued message"
            title="Remove queued message"
            onClick={() => onRemove(q.id)}
          >
            <span className="codicon codicon-close" aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  )
}

function queuedLabel(q: QueuedMessage): string {
  const count = q.attachments?.length ?? 0
  const suffix = count === 0 ? "" : count === 1 ? " · 1 attachment" : ` · ${count} attachments`
  if (!q.text) return suffix ? suffix.slice(3) : ""
  // The queue holds a prompt as it will be sent, whole paths and all. The row
  // has one line, so it names each mention the way the composer did (#841).
  const shown = new MentionBook().load({
    text: q.text,
    mentions: q.mentions,
    conversationMentions: q.conversationMentions,
    attachments: q.attachments?.filter((a) => !a.mime.startsWith("image/")),
  })
  return shown + suffix
}
