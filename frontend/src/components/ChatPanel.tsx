import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { ChatItem } from '../types'
import { ChatMessage } from './ChatMessage'
import { DraftMessage, TypingIndicator } from './Pending'
import { ResultCard } from './ResultCard'
import { SendIcon } from './icons'

type ChatPanelProps = {
  readonly items: readonly ChatItem[]
  readonly subtitle: string
  readonly busy: boolean
  /** Preview of the answer being generated. */
  readonly draft: string | null
  readonly onSend: (text: string) => void
}

export function ChatPanel({ items, subtitle, busy, draft, onSend }: ChatPanelProps) {
  const [input, setInput] = useState('')
  const logRef = useRef<HTMLDivElement>(null)

  // Keep the newest message in view.
  useEffect(() => {
    const log = logRef.current
    if (log) log.scrollTop = log.scrollHeight
  }, [items, busy, draft])

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const text = input.trim()
    if (!text || busy) return
    onSend(text)
    setInput('')
  }

  return (
    <section className="card chat-panel" aria-labelledby="chat-title">
      <div className="chat-panel__header">
        <h2 id="chat-title" className="card__title">
          Digitaler Kundenassistent
        </h2>
        <p className="muted">{subtitle}</p>
      </div>

      <div className="chat-panel__log" role="log" aria-live="polite" ref={logRef}>
        {items.map((item) =>
          item.kind === 'message' ? (
            <ChatMessage
              key={item.id}
              role={item.role}
              text={item.text}
              citations={item.citations}
              tone={item.tone}
            />
          ) : (
            <ResultCard
              key={item.id}
              status={item.status}
              title={item.title}
              detail={item.detail}
            />
          ),
        )}
        {busy && (draft === null ? <TypingIndicator /> : <DraftMessage text={draft} />)}
      </div>

      <form className="chat-panel__composer" onSubmit={handleSubmit}>
        <input
          type="text"
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder="Nachricht schreiben…"
          aria-label="Nachricht"
          maxLength={1000}
          autoComplete="off"
          autoFocus
        />
        <button type="submit" aria-label="Senden" disabled={busy || !input.trim()}>
          <SendIcon />
        </button>
      </form>
    </section>
  )
}
