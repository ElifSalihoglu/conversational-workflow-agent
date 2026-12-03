/*
 * Client for the backend `POST /api/chat`. The backend is the source of truth
 * for authentication, the ±30% rule and FAQ answers; this module only
 * transports and validates the response shape.
 */

import type {
  AccountStatus,
  ChatErrorCode,
  Citation,
  ChatApiResponse as SharedChatApiResponse,
} from '../../src/contract/chatApi'

// The wire types come from the backend contract (src/contract/chatApi.ts), the
// single source of truth. Type-only import: nothing of it ends up in the bundle.
export type { AccountStatus, ChatErrorCode, Citation }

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
  /** Why the backend rejected the request, if it said so. */
  readonly code: ChatErrorCode | undefined
  readonly retryAfterSeconds: number | undefined

  constructor(message: string, details: { code?: ChatErrorCode; retryAfterSeconds?: number } = {}) {
    super(message)
    this.name = 'ChatApiError'
    this.code = details.code
    this.retryAfterSeconds = details.retryAfterSeconds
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

const ERROR_CODES: readonly string[] = [
  'conversation_busy',
  'rate_limited',
  'server_busy',
  'auth_throttled',
] satisfies ChatErrorCode[]

async function requestError(response: Response): Promise<ChatApiError> {
  const body: unknown = await response.json().catch(() => null)
  const code = isRecord(body) && typeof body.code === 'string' && ERROR_CODES.includes(body.code)
  const retryAfter = Number(response.headers.get('Retry-After'))
  return new ChatApiError(`Request failed with status ${response.status}`, {
    ...(code ? { code: body.code as ChatErrorCode } : {}),
    ...(retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
  })
}

const STREAM_TYPE = 'application/x-ndjson'

/** Reads a streamed turn: any number of drafts, then the result. Without a result the turn failed. */
async function readStream(
  body: ReadableStream<Uint8Array>,
  onDraft: (text: string) => void,
): Promise<ChatApiResponse> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    buffer += decoder.decode(value, { stream: !done })
    const lines = buffer.split('\n')
    // The last piece is not a complete line yet.
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      const event: unknown = JSON.parse(line)
      if (!isRecord(event)) break
      if (event.event === 'draft' && typeof event.text === 'string') onDraft(event.text)
      else if (event.event === 'final') return parseChatResponse(event.response)
      else throw new ChatApiError('The turn failed while streaming')
    }
    if (done) throw new ChatApiError('The stream ended without a result')
  }
}

/**
 * Sends one message. With `onDraft`, generated answers are previewed while they
 * are written; the returned response is the result either way.
 */
export async function sendChatMessage(
  message: string,
  conversationId: string | null,
  onDraft?: (text: string) => void,
): Promise<ChatApiResponse> {
  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(onDraft ? { Accept: `${STREAM_TYPE}, application/json` } : {}),
    },
    body: JSON.stringify({ message, conversationId }),
  })
  if (!response.ok) {
    throw await requestError(response)
  }
  if (onDraft && response.body && response.headers.get('Content-Type')?.startsWith(STREAM_TYPE)) {
    return readStream(response.body, onDraft)
  }
  return parseChatResponse(await response.json())
}
