import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { ChatItem } from '../types'
import { ChatMessage } from './ChatMessage'
import { ResultCard } from './ResultCard'
import { SendIcon } from './icons'

type ChatPanelProps = {
  readonly items: readonly ChatItem[]
  readonly subtitle: string
  readonly busy: boolean
  readonly onSend: (text: string) => void
}

export function ChatPanel({ items, subtitle, busy, onSend }: ChatPanelProps) {
  const [draft, setDraft] = useState('')
  const logRef = useRef<HTMLDivElement>(null)

  // Keep the newest message in view.
  useEffect(() => {
    const log = logRef.current
    if (log) log.scrollTop = log.scrollHeight
  }, [items, busy])

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const text = draft.trim()
    if (!text || busy) return
    onSend(text)
    setDraft('')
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
        {busy && <ChatMessage role="assistant" text="Einen Moment …" tone="loading" />}
      </div>

      <form className="chat-panel__composer" onSubmit={handleSubmit}>
        <input
          type="text"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Nachricht schreiben…"
          aria-label="Nachricht"
          maxLength={1000}
          autoComplete="off"
          autoFocus
        />
        <button type="submit" aria-label="Senden" disabled={busy || !draft.trim()}>
          <SendIcon />
        </button>
      </form>
    </section>
  )
}
