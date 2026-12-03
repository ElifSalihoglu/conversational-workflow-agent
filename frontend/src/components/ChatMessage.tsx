import type { Citation } from '../api'
import { formatSource } from '../format'

type ChatMessageProps = {
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly citations?: readonly Citation[]
  readonly tone?: 'error' | 'loading'
}

export function ChatMessage({ role, text, citations, tone }: ChatMessageProps) {
  const className = ['message', `message--${role}`, tone && `message--${tone}`]
    .filter(Boolean)
    .join(' ')
  return (
    <div className={className}>
      <span className="visually-hidden">{role === 'user' ? 'Sie:' : 'Assistent:'}</span>
      {/* Rendered as text, never as HTML. */}
      <div className="message__bubble">
        <p>{text}</p>
        {citations && (
          <div className="message__sources">
            <span>Quellen:</span>
            <ul>
              {citations.map((citation) => (
                <li key={citation.id}>{formatSource(citation)}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  )
}
