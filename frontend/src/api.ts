/*
 * Client for the backend `POST /api/chat`. The backend is the source of truth
 * for authentication, the ±30% rule and FAQ answers; this module only
 * transports and validates the response shape.
 */

/** Verification status as reported by the backend. */
export type AccountStatus =
  | { readonly verified: false }
  | { readonly verified: true; readonly kundennummer: string; readonly abschlag: number }

export type ChatResponseType =
  | 'faq'
  | 'fallback'
  | 'workflow_prompt'
  | 'authentication_failed'
  | 'abschlag_changed'
  | 'employee_callback'
  | 'no_change'
  | 'small_talk'
  | 'workflow_cancelled'
  | 'workflow_on_hold'

export type ChatApiResponse = {
  readonly conversationId: string
  /** Unknown future types are kept as strings and rendered as plain replies. */
  readonly type: ChatResponseType | (string & {})
  readonly reply: string
  /** Present only when the backend changes the verification status. */
  readonly account?: AccountStatus
}

export class ChatApiError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ChatApiError'
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

function parseAccount(value: unknown): AccountStatus | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new ChatApiError('Invalid account status')
  if (value.verified === false) return { verified: false }
  if (
    value.verified === true &&
    typeof value.kundennummer === 'string' &&
    typeof value.abschlag === 'number'
  ) {
    return { verified: true, kundennummer: value.kundennummer, abschlag: value.abschlag }
  }
  throw new ChatApiError('Invalid account status')
}

function parseChatResponse(value: unknown): ChatApiResponse {
  if (
    !isRecord(value) ||
    typeof value.conversationId !== 'string' ||
    typeof value.type !== 'string' ||
    typeof value.reply !== 'string'
  ) {
    throw new ChatApiError('Unexpected response from server')
  }
  return {
    conversationId: value.conversationId,
    type: value.type,
    reply: value.reply,
    account: parseAccount(value.account),
  }
}

export async function sendChatMessage(
  message: string,
  conversationId: string | null,
): Promise<ChatApiResponse> {
  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, conversationId }),
  })
  if (!response.ok) {
    throw new ChatApiError(`Request failed with status ${response.status}`)
  }
  return parseChatResponse(await response.json())
}
