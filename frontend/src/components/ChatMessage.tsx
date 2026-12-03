import type { Citation } from '../api'
import { formatSourceDetail, formatSourceTitle } from '../format'

type ChatMessageProps = {
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly citations?: readonly Citation[]
  readonly tone?: 'error' | 'notice'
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
            <span>{citations.length === 1 ? 'Quelle' : `Quellen (${citations.length})`}</span>
            <ul>
              {citations.map((citation) => (
                <li key={citation.id}>
                  <span className="source__id">{citation.id}</span>
                  <span>
                    <span className="source__title">{formatSourceTitle(citation)}</span>
                    <span className="source__detail">{formatSourceDetail(citation)}</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  )
}
