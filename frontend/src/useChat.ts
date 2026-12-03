import { useCallback, useRef, useState } from 'react'
import { sendChatMessage, type AccountStatus, type ChatApiResponse } from './api'
import type { ChatItem } from './types'

const ERROR_TEXT = 'Es ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.'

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
      const response = await sendChatMessage(text, conversationId.current)
      conversationId.current = response.conversationId
      // The card changes only when the backend reports a new status.
      if (response.account !== undefined) {
        setAccount(response.account)
      }
      setItems((current) => [...current, toChatItem(response, newId())])
    } catch {
      setItems((current) => [
        ...current,
        { id: newId(), kind: 'message', role: 'assistant', text: ERROR_TEXT, tone: 'error' },
      ])
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }, [])

  return { items, account, busy, send }
}
