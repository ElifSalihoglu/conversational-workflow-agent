/* What the assistant shows while a turn is running. */

export function TypingIndicator() {
  return (
    <div className="message message--assistant message--loading">
      <div className="message__bubble">
        <span className="typing" aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
        <span className="visually-hidden">Der Assistent antwortet …</span>
      </div>
    </div>
  )
}

/** A preview: the answer is still being written and checked, and may be replaced. */
export function DraftMessage({ text }: { readonly text: string }) {
  return (
    <div className="message message--assistant message--draft">
      {/* Not announced piece by piece: screen readers get the finished answer. */}
      <div className="message__bubble" aria-hidden="true">
        <p>
          {text}
          <span className="message__cursor" />
        </p>
        <p className="message__status">Antwort wird geschrieben und geprüft …</p>
      </div>
      <span className="visually-hidden">Der Assistent antwortet …</span>
    </div>
  )
}
