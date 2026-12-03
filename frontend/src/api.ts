/*
 * Client for the backend `POST /api/chat`. The backend is the source of truth
 * for authentication, the ±30% rule and FAQ answers; this module only
 * transports and validates the response shape.
 */

import type { AccountStatus, Citation, ChatApiResponse as SharedChatApiResponse } from '../../src/contract/chatApi'

// The wire types come from the backend contract (src/contract/chatApi.ts), the
// single source of truth. Type-only import: nothing of it ends up in the bundle.
export type { AccountStatus, Citation }

export type ChatResponseType = SharedChatApiResponse['type']

/**
 * What this client accepts from the backend. The shared contract lists the
 * response types the backend sends today; unknown future types are kept as
 * strings and rendered as plain replies, so `type` is deliberately wider here.
 */
export type ChatApiResponse = {
  readonly conversationId: SharedChatApiResponse['conversationId']
  readonly type: ChatResponseType | (string & {})
  readonly reply: SharedChatApiResponse['reply']
  /** Sources of a `knowledge` answer. */
  readonly citations?: readonly Citation[]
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

const SOURCE_TYPES: readonly string[] = ['markdown', 'json', 'pdf'] satisfies Citation['sourceType'][]

const isOptional = (value: unknown, type: 'string' | 'number'): boolean =>
  value === undefined || typeof value === type

function isCitation(value: unknown): value is Citation {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.sourceId === 'string' &&
    typeof value.sourceType === 'string' &&
    SOURCE_TYPES.includes(value.sourceType) &&
    typeof value.chunkIndex === 'number' &&
    isOptional(value.section, 'string') &&
    isOptional(value.entryId, 'string') &&
    isOptional(value.page, 'number')
  )
}

/** A knowledge answer is only shown together with its sources. */
function parseCitations(value: unknown): readonly Citation[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every(isCitation)) {
    throw new ChatApiError('Invalid citations')
  }
  return value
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
    citations: value.type === 'knowledge' ? parseCitations(value.citations) : undefined,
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
