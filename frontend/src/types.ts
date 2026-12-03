import type { Citation } from './api'

/** One entry in the chat timeline: a text message or a result card. */
export type ChatItem =
  | {
      readonly id: string
      readonly kind: 'message'
      readonly role: 'user' | 'assistant'
      readonly text: string
      /** Sources of an answer generated from documents. */
      readonly citations?: readonly Citation[]
      /** Visual hint only: a failed request, or a notice from the client itself. */
      readonly tone?: 'error' | 'notice'
    }
  | {
      readonly id: string
      readonly kind: 'result'
      readonly status: ResultStatus
      readonly title: string
      readonly detail: string
    }

export type ResultStatus = 'success' | 'info'
