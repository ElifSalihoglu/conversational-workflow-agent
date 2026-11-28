/** One entry in the chat timeline: a text message or a result card. */
export type ChatItem =
  | {
      readonly id: string
      readonly kind: 'message'
      readonly role: 'user' | 'assistant'
      readonly text: string
      /** Visual hint only, e.g. for connection errors. */
      readonly tone?: 'error'
    }
  | {
      readonly id: string
      readonly kind: 'result'
      readonly status: ResultStatus
      readonly title: string
      readonly detail: string
    }

export type ResultStatus = 'success' | 'info'
