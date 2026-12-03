import { useCallback, useRef, useState } from 'react'
import { sendChatMessage, type AccountStatus, type ChatApiResponse } from './api'
import { SESSION_EXPIRED_NOTICE, errorText, sessionLost } from './notices'
import type { ChatItem } from './types'

/**
 * Presentation mapping only: which component shows a backend result.
 * The decision itself (changed / callback / failed) was made by the backend.
 */
function toChatItem(response: ChatApiResponse, id: string): ChatItem {
  switch (response.type) {
    case 'abschlag_changed':
      return { id, kind: 'result', status: 'success', title: 'Änderung gespeichert', detail: response.reply }
    case 'callback_scheduled':
      return { id, kind: 'result', status: 'success', title: 'Rückruf vorgemerkt', detail: response.reply }
    case 'employee_callback':
      return { id, kind: 'result', status: 'info', title: 'Rückruf durch einen Mitarbeiter', detail: response.reply }
    default:
      return { id, kind: 'message', role: 'assistant', text: response.reply, citations: response.citations }
  }
}

export function useChat() {
  const [items, setItems] = useState<readonly ChatItem[]>([])
  const [account, setAccount] = useState<AccountStatus>({ verified: false })
  const [busy, setBusy] = useState(false)
  // Preview of the answer being generated; never part of the timeline.
  const [draft, setDraft] = useState<string | null>(null)
  // Issued by the backend; sent back so multi-turn workflows keep their state.
  const conversationId = useRef<string | null>(null)
  const inFlight = useRef(false)
  const nextId = useRef(0)

  const send = useCallback(async (text: string) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)

    const newId = () => `item-${nextId.current++}`
    setItems((current) => [...current, { id: newId(), kind: 'message', role: 'user', text }])

    try {
      const sentId = conversationId.current
      const response = await sendChatMessage(text, sentId, setDraft)
      conversationId.current = response.conversationId
      // The card changes only when the backend reports a new status.
      if (response.account !== undefined) {
        setAccount(response.account)
      }
      const added: ChatItem[] = sessionLost(sentId, response.conversationId)
        ? [{ id: newId(), kind: 'message', role: 'assistant', text: SESSION_EXPIRED_NOTICE, tone: 'notice' }]
        : []
      added.push(toChatItem(response, newId()))
      setItems((current) => [...current, ...added])
    } catch (error) {
      setItems((current) => [
        ...current,
        { id: newId(), kind: 'message', role: 'assistant', text: errorText(error), tone: 'error' },
      ])
    } finally {
      setDraft(null)
      inFlight.current = false
      setBusy(false)
    }
  }, [])

  return { items, account, busy, draft, send }
}
