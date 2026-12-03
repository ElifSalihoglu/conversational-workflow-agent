/*
 * The fixed texts the client itself shows: why a request was not answered, and
 * that a session is gone.
 */
import { ChatApiError } from './api'

const GENERIC_ERROR = 'Es ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.'

export const SESSION_EXPIRED_NOTICE =
  'Ihre vorherige Sitzung ist abgelaufen oder nicht mehr verfügbar. Ein neues Gespräch wurde begonnen; ' +
  'frühere Angaben und die Bestätigung Ihrer Identität gelten nicht mehr.'

function wait(seconds: number | undefined): string {
  if (seconds === undefined) return 'in einem Moment'
  if (seconds < 120) return seconds === 1 ? 'in 1 Sekunde' : `in ${seconds} Sekunden`
  return `in etwa ${Math.ceil(seconds / 60)} Minuten`
}

export function errorText(error: unknown): string {
  if (!(error instanceof ChatApiError)) return GENERIC_ERROR
  const retry = `Bitte versuchen Sie es ${wait(error.retryAfterSeconds)} erneut.`
  switch (error.code) {
    case 'conversation_busy':
      return 'Ihre vorherige Nachricht wird noch bearbeitet. Diese Nachricht wurde nicht verarbeitet. Bitte senden Sie sie in einem Moment erneut.'
    case 'rate_limited':
      return `Zu viele Anfragen. Ihre Nachricht wurde nicht verarbeitet. ${retry}`
    case 'server_busy':
      return `Der Assistent ist gerade ausgelastet. Ihre Nachricht wurde nicht verarbeitet. ${retry}`
    case 'auth_throttled':
      return `Zu viele fehlgeschlagene Anmeldeversuche. Es wurde nichts geändert. ${retry}`
    default:
      return GENERIC_ERROR
  }
}

/** The server answers under a new id when it no longer has the conversation that was sent. */
export const sessionLost = (sentId: string | null, receivedId: string): boolean =>
  sentId !== null && sentId !== receivedId
