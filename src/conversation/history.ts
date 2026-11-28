import { sanitizeForGeneration } from "./sanitize";

/**
 * Short-term conversation memory: the last few messages of one conversation.
 *
 * It is context for understanding the next message, never a source of
 * truth. Authentication, collected values and business decisions live only
 * in the workflow state (state.ts).
 *
 * Digits are masked when a message is stored, so the history can never hold
 * a Kundennummer, PLZ or amount. Values the model needs (the requested amount,
 * which slot is awaited) come from the workflow state instead.
 *
 * The general conversation model gets a different, separate buffer (see
 * appendGeneralExchange): general turns only, with context-aware redaction
 * instead of masking every digit.
 */
export type ConversationMessage = {
  readonly role: "user" | "assistant";
  readonly content: string;
};

/** Three exchanges (user + assistant) are enough to resolve a follow-up message. */
export const MAX_HISTORY_MESSAGES = 6;

const maskDigits = (text: string): string => text.replace(/\d/g, "#");

/** Returns the history with one exchange appended, bounded to the most recent messages. */
export function appendExchange(
  history: readonly ConversationMessage[],
  userMessage: string,
  assistantReply: string,
): readonly ConversationMessage[] {
  return [
    ...history,
    { role: "user" as const, content: maskDigits(userMessage) },
    { role: "assistant" as const, content: maskDigits(assistantReply) },
  ].slice(-MAX_HISTORY_MESSAGES);
}

/** Same bound as the workflow history: three exchanges are enough for a follow-up. */
export const MAX_CHAT_CONTEXT_MESSAGES = 6;

/**
 * Appends one general-conversation exchange to the generator's context.
 * Both sides are redacted (sanitizeForGeneration, including the workflow's
 * known credentials), so identifiers never enter it, while quantities, years and amounts survive for follow-ups.
 */
export function appendGeneralExchange(
  context: readonly ConversationMessage[],
  userMessage: string,
  assistantReply: string,
  secrets: readonly string[] = [],
): readonly ConversationMessage[] {
  return [
    ...context,
    { role: "user" as const, content: sanitizeForGeneration(userMessage, secrets).text },
    { role: "assistant" as const, content: sanitizeForGeneration(assistantReply, secrets).text },
  ].slice(-MAX_CHAT_CONTEXT_MESSAGES);
}
