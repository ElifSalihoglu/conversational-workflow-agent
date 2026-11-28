type ChatMessageProps = {
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly tone?: 'error' | 'loading'
}

export function ChatMessage({ role, text, tone }: ChatMessageProps) {
  const className = ['message', `message--${role}`, tone && `message--${tone}`]
    .filter(Boolean)
    .join(' ')
  return (
    <div className={className}>
      <span className="visually-hidden">{role === 'user' ? 'Sie:' : 'Assistent:'}</span>
      {/* Rendered as text, never as HTML. */}
      <p className="message__bubble">{text}</p>
    </div>
  )
}
