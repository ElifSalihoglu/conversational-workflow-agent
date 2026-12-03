/* The PostgreSQL conversation store with a fake pool; the real database is covered by persistence.integration.ts. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IDLE } from "../conversation/state";
import { createPgConversationStore } from "./conversationStore";

describe("PostgreSQL conversation store", () => {
  it("keeps a saved turn when removing expired conversations fails, and logs no content", async (t) => {
    const statements: string[] = [];
    const store = createPgConversationStore({
      query: async (sql: string) => {
        const statement = sql.trim().split(/\s+/)[0]!;
        statements.push(statement);
        if (statement === "DELETE") throw new Error("cleanup refused");
        return { rows: [] };
      },
    } as never);
    const logged = t.mock.method(console, "error", () => {});

    await store.set("00000000-0000-4000-8000-000000000001", {
      state: IDLE,
      history: [{ role: "user", content: "privater Inhalt" }],
      chatContext: [],
      summary: "",
      pendingSummary: [],
    });

    assert.deepEqual(statements, ["INSERT", "DELETE"]);
    assert.equal(logged.mock.callCount(), 1);
    const line = String(logged.mock.calls[0]!.arguments[0]);
    assert.match(line, /storage\.cleanup_failed/);
    assert.doesNotMatch(line, /privater Inhalt/);
  });
});
