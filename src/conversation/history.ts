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
