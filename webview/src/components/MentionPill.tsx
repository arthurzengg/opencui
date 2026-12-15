import type { Pill } from "../mention-pills"

type Props = {
  pill: Pill
  /** Armed by Backspace in the composer: the next one deletes it. */
  selected?: boolean
  /** Shown on hover in place of the pill's own: a chat's title as it reads today. */
  title?: string
  /** Opens what the pill stands for. Without it the pill is not a control. */
  onOpen?: () => void
}

/**
 * One mention: the icon of its kind, then its name (#841). The `@` stays in
 * the text, unseen, and the icon is drawn in its box, so a pill takes exactly
 * the room `@name` takes as plain text. The composer's textarea holds those
 * characters and has to wrap as this does, and a sent message must not
 * re-wrap when it is opened for editing.
 */
export function MentionPill({ pill, selected, title, onOpen }: Props) {
  const body = (
    <>
      <span className="mention-lead">
        <span className="mention-at">
          @<span className={`codicon codicon-${pill.icon}`} aria-hidden="true" />
        </span>
        {pill.dir && <span className="mention-dir">{pill.dir}</span>}
      </span>
      {pill.name}
    </>
  )
  const hover = title ?? pill.title
  if (!onOpen) {
    return (
      <span className={selected ? "mention-chip mention-chip-selected" : "mention-chip"} data-kind={pill.kind} title={hover}>
        {body}
      </span>
    )
  }
  return (
    <span
      className="mention-chip is-link"
      data-kind={pill.kind}
      title={hover}
      role="link"
      tabIndex={0}
      aria-label={`Open ${hover}`}
      // The message around it listens for click-to-edit.
      onClick={(e) => {
        e.stopPropagation()
        onOpen()
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") onOpen()
      }}
    >
      {body}
    </span>
  )
}
