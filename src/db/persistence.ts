import type pg from "pg";
import { createPgConversationStore } from "./conversationStore";
import { createPgAbschlagService, createPgCallbackService } from "./services";

/** Everything the server keeps, on one PostgreSQL pool. The schema must be migrated. */
export function createPgPersistence(pool: pg.Pool) {
  return {
    store: createPgConversationStore(pool),
    abschlag: createPgAbschlagService(pool),
    callback: createPgCallbackService(pool),
    /** Readiness: the database answers and the schema is there. */
    checkDatabase: async () => void (await pool.query("SELECT 1 FROM conversations LIMIT 0")),
  };
}
