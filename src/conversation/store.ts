import type { ConversationMessage } from "./history";
import type { ConversationState } from "./state";

/**
 * Everything kept per conversationId, as three separate parts:
 * - state:       authoritative workflow state (truth for rules and side effects);
 * - history:     bounded, digit-masked recent messages (context for the router and interpreter);
 * - chatContext: bounded, redacted general-conversation turns only (context for the generator).
 */
export type ConversationRecord = {
  readonly state: ConversationState;
  readonly history: readonly ConversationMessage[];
  readonly chatContext: readonly ConversationMessage[];
};

/**
 * Storage boundary for conversations, keyed by conversationId.
 *
 * Demo simplification: the in-memory implementation lives in one
 * process. A horizontally scaled production system needs a shared, durable
 * store (e.g. Redis or a database) with expiry and concurrency control;
 * only this module would change.
 */
export type ConversationStore = {
  get(conversationId: string): Promise<ConversationRecord | undefined>;
  set(conversationId: string, record: ConversationRecord): Promise<void>;
};

/** Process-local store: lost on restart, no expiry, not shared between instances. */
export function createInMemoryConversationStore(): ConversationStore {
  const records = new Map<string, ConversationRecord>();
  return {
    get: async (conversationId) => records.get(conversationId),
    set: async (conversationId, record) => {
      records.set(conversationId, record);
    },
  };
}
