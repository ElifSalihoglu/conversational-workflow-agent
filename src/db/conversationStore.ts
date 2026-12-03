/*
 * Conversations on PostgreSQL. Collected, unauthenticated credentials are never
 * written: they are kept in this process only, so after a restart the workflow
 * asks for them again. Everything else, including a completed authentication
 * (the customer id) and the failed-attempt count, is restored.
 *
 * History and general context are stored as the server hands them over, that
 * is, already redacted. Expiry is measured on the database clock.
 */
import type pg from "pg";
import type { ConversationState } from "../conversation/state";
import {
  CLEANUP_INTERVAL_MS,
  CONVERSATION_IDLE_TIMEOUT_MS,
  type ConversationRecord,
  type ConversationStore,
} from "../conversation/store";
import { describeError } from "../observability/logger";
import { initialCredentials } from "../workflow/credentials";
import type { CredentialState } from "../workflow/types";

type Transient = { readonly operationId: string; readonly credentials: CredentialState };

const withCredentials = (state: ConversationState, credentials: CredentialState): ConversationState =>
  state.status === "idle" ? state : { status: "active", workflow: { ...state.workflow, credentials } };

/** The credentials of a state that must stay in memory, or undefined if it holds none. */
function transientOf(state: ConversationState): Transient | undefined {
  if (state.status === "idle") return undefined;
  const { operationId, credentials } = state.workflow;
  if (credentials.status !== "collecting") return undefined;
  return credentials.kundennummer === null && credentials.plz === null ? undefined : { operationId, credentials };
}

type Row = {
  state: ConversationState;
  history: ConversationRecord["history"];
  chat_context: ConversationRecord["chatContext"];
  summary: string;
  pending_summary: ConversationRecord["pendingSummary"];
};

export function createPgConversationStore(
  pool: Pick<pg.Pool, "query">,
  { idleTimeoutMs = CONVERSATION_IDLE_TIMEOUT_MS }: { readonly idleTimeoutMs?: number } = {},
): ConversationStore {
  const transient = new Map<string, Transient>();
  const idleSeconds = idleTimeoutMs / 1000;
  let nextCleanup = 0;

  /** Deletes expired conversations only; operations and their effects stay. A failure does not fail the turn. */
  async function removeExpired(): Promise<void> {
    if (performance.now() < nextCleanup) return;
    nextCleanup = performance.now() + CLEANUP_INTERVAL_MS;
    try {
      const { rows } = await pool.query<{ conversation_id: string }>(
        "DELETE FROM conversations WHERE updated_at <= now() - make_interval(secs => $1) RETURNING conversation_id",
        [idleSeconds],
      );
      for (const row of rows) transient.delete(row.conversation_id);
    } catch (error) {
      console.error(JSON.stringify({ time: new Date().toISOString(), event: "storage.cleanup_failed", ...describeError(error) }));
    }
  }

  return {
    async get(conversationId) {
      const { rows } = await pool.query<Row>(
        `SELECT state, history, chat_context, summary, pending_summary FROM conversations
         WHERE conversation_id = $1 AND updated_at > now() - make_interval(secs => $2)`,
        [conversationId, idleSeconds],
      );
      const row = rows[0];
      if (row === undefined) {
        transient.delete(conversationId);
        return undefined;
      }
      const held = transient.get(conversationId);
      const { state } = row;
      return {
        state:
          held !== undefined && state.status === "active" && state.workflow.operationId === held.operationId
            ? withCredentials(state, held.credentials)
            : state,
        history: row.history,
        chatContext: row.chat_context,
        summary: row.summary,
        pendingSummary: row.pending_summary,
      };
    },

    async set(conversationId, record) {
      const held = transientOf(record.state);
      const state = held === undefined ? record.state : withCredentials(record.state, initialCredentials());
      await pool.query(
        `INSERT INTO conversations (conversation_id, state, history, chat_context, summary, pending_summary)
         VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5, $6::jsonb)
         ON CONFLICT (conversation_id) DO UPDATE SET
           state = EXCLUDED.state, history = EXCLUDED.history, chat_context = EXCLUDED.chat_context,
           summary = EXCLUDED.summary, pending_summary = EXCLUDED.pending_summary, updated_at = now()`,
        [
          conversationId,
          JSON.stringify(state),
          JSON.stringify(record.history),
          JSON.stringify(record.chatContext),
          record.summary,
          JSON.stringify(record.pendingSummary),
        ],
      );
      // Only after the write succeeded, so memory and database describe the same turn.
      if (held === undefined) transient.delete(conversationId);
      else transient.set(conversationId, held);
      await removeExpired();
    },
  };
}
