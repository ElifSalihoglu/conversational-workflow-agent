import type { ConversationMessage } from "./history";
import type { ConversationState } from "./state";

/**
 * Everything kept per conversationId, as three separate parts:
 * - state:       authoritative workflow state (truth for rules and side effects);
 * - history:     bounded, digit-masked recent messages (context for the router and interpreter);
 * - chatContext: bounded, redacted general-conversation turns only (context for the generator);
 * - summary, pendingSummary: the generator's older context, never used by code for decisions.
 */
export type ConversationRecord = {
  readonly state: ConversationState;
  readonly history: readonly ConversationMessage[];
  readonly chatContext: readonly ConversationMessage[];
  /** Rolling recap (at most 600 characters) of general turns that left chatContext. Untrusted context for the generator only. */
  readonly summary: string;
  /** Evicted general messages waiting for the next summarization (at most 6). */
  readonly pendingSummary: readonly ConversationMessage[];
};

/**
 * Storage boundary for conversations, keyed by conversationId.
 *
 * A conversation is a session: one that has not been saved for the idle timeout
 * is gone, with its workflow state, authentication and memory. There is no
 * background worker; expired records are never returned and are removed while
 * others are being saved. Applied operations are not part of a conversation and
 * are not affected.
 *
 * The in-memory implementation below is for tests and runs without a database;
 * db/conversationStore.ts is the durable one.
 */
export type ConversationStore = {
  get(conversationId: string): Promise<ConversationRecord | undefined>;
  set(conversationId: string, record: ConversationRecord): Promise<void>;
};

export const CONVERSATION_IDLE_TIMEOUT_MS = 30 * 60_000;
/** At most one removal of expired records per interval. */
export const CLEANUP_INTERVAL_MS = 60_000;

/** Process-local store: lost on restart, not shared between instances. */
export function createInMemoryConversationStore({
  idleTimeoutMs = CONVERSATION_IDLE_TIMEOUT_MS,
  now = () => performance.now(),
}: { readonly idleTimeoutMs?: number; readonly now?: () => number } = {}): ConversationStore {
  const records = new Map<string, { record: ConversationRecord; expiresAt: number }>();
  let nextCleanup = 0;
  return {
    get: async (conversationId) => {
      const entry = records.get(conversationId);
      if (entry === undefined || entry.expiresAt > now()) return entry?.record;
      records.delete(conversationId);
      return undefined;
    },
    set: async (conversationId, record) => {
      const time = now();
      if (time >= nextCleanup) {
        nextCleanup = time + CLEANUP_INTERVAL_MS;
        for (const [id, { expiresAt }] of records) if (expiresAt <= time) records.delete(id);
      }
      records.set(conversationId, { record, expiresAt: time + idleTimeoutMs });
    },
  };
}
