/* PostgreSQL integration tests (`npm run test:db`, needs RAG_TEST_DATABASE_URL). */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, beforeEach, describe, it, mock, type TestContext } from "node:test";
import { IdempotencyConflictError } from "../app/abschlagService";
import { WORKFLOW_MESSAGES } from "../app/workflowMessages";
import { createTestDatabase } from "../rag/testDatabase";
import { createChatServer, type ChatServerDependencies } from "../server/server";
import { migrate } from "./migrate";
import { createPgPersistence } from "./persistence";

const db = createTestDatabase();

const rows = async (sql: string) => (await db.pool.query(sql)).rows;
const count = async (table: string) => (await rows(`SELECT count(*)::int AS n FROM ${table}`))[0].n as number;

/** A freshly started server on the same database: nothing carries over in memory. */
async function startServer(t: TestContext, overrides: ChatServerDependencies = {}) {
  const server = createChatServer({
    ...createPgPersistence(db.pool),
    route: async (message) =>
      message === "Erzähl was"
        ? { intent: "GENERAL" }
        : { intent: "CHANGE_ABSCHLAG", requestedAmount: 90 },
    interpret: null,
    converse: async () => ({ outcome: "ANSWER", reply: "Gern." }),
    summarize: null,
    ...overrides,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const stop = () => new Promise<void>((resolve) => (server.listening ? server.close(() => resolve()) : resolve()));
  t.after(stop);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat`;
  const send = async (message: string, conversationId?: string) => {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },  body: JSON.stringify({ message, conversationId }) });
    assert.equal(res.status, 200);
    return (await res.json()) as Record<string, string>;
  };
  return { send, stop };
}

describe("PostgreSQL persistence", () => {
  before(() => db.setup());
  after(() => db.teardown());
  beforeEach(async () => {
    mock.method(console, "log", () => {});
    mock.method(console, "error", () => {});
    await db.pool.query("TRUNCATE conversations, operations, scheduled_changes, callbacks");
  });
  afterEach(() => mock.restoreAll());

  it("applies each migration once, also on a database that already has the RAG table", async () => {
    // setup() has migrated; starting again, even twice at once, applies nothing.
    assert.deepEqual(await Promise.all([migrate(db.pool), migrate(db.pool)]), [[], []]);
    // As on a volume initialised before the runner existed: the tables are there, the records are not.
    await db.pool.query("DROP TABLE schema_migrations, conversations, callbacks, scheduled_changes, operations");
    assert.deepEqual(await migrate(db.pool), ["001_rag.sql", "002_app.sql"]);
  });

  it("writes each operation once, together with its effect", async () => {
    const { abschlag, callback } = createPgPersistence(db.pool);
    const first = { operationId: "op-1", customerId: "48213", requestedAmount: 90.5 };
    await Promise.all([abschlag.changeAbschlag(first), abschlag.changeAbschlag(first)]);
    await abschlag.changeAbschlag({ ...first, operationId: "op-2", requestedAmount: 100 });
    // A late retry of the older operation does not overwrite the newer change.
    await abschlag.changeAbschlag(first);
    assert.equal(await abschlag.getScheduledAbschlag("48213"), 100);
    await assert.rejects(abschlag.changeAbschlag({ ...first, requestedAmount: 95 }), IdempotencyConflictError);

    const employee = { operationId: "op-3", customerId: "48213", requestedAmount: 500 };
    const scheduled = { operationId: "op-4", customerId: "73904", topic: "Tarif", window: "vormittags" } as const;
    for (let i = 0; i < 2; i++) {
      await abschlag.requestEmployeeCallback(employee);
      await callback.scheduleCallback(scheduled);
    }
    await assert.rejects(callback.scheduleCallback({ ...scheduled, window: "nachmittags" }), IdempotencyConflictError);
    assert.deepEqual([await count("operations"), await count("callbacks")], [4, 2]);
    assert.deepEqual(await abschlag.findOperation("op-3"), { kind: "employee_callback", ...employee });
    assert.deepEqual(await callback.findOperation("op-4"), { kind: "callback_scheduled", ...scheduled });

    // The effect violates a constraint: the operation record is rolled back with it.
    await assert.rejects(abschlag.changeAbschlag({ operationId: "op-5", customerId: "48213", requestedAmount: -1 }));
    assert.equal(await abschlag.findOperation("op-5"), null);
  });

  it("restores conversations after a restart, without the collected credentials", async (t) => {
    const first = await startServer(t);
    const general = (await first.send("Erzähl was")).conversationId!;
    const change = (await first.send("Abschlag auf 90 Euro ändern, aber noch nicht ausführen")).conversationId!;
    assert.equal((await first.send("Kundennummer 48213", change)).type, "workflow_prompt");
    assert.doesNotMatch(JSON.stringify(await rows("SELECT * FROM conversations")), /48213|50667/);
    // Within one process the collected value is still there.
    assert.equal((await createPgPersistence(db.pool).store.get(change))?.state.status, "active");
    await db.pool.query("UPDATE conversations SET summary = 'Es ging um Solar.' WHERE conversation_id = $1", [general]);
    await first.stop();

    const restored = await createPgPersistence(db.pool).store.get(general);
    assert.equal(restored?.summary, "Es ging um Solar.");
    assert.deepEqual(restored.chatContext.map((message) => message.content), ["Erzähl was", "Gern."]);
    assert.equal(restored.history.length, 2);

    const second = await startServer(t);
    // The Kundennummer is gone, so the PLZ alone does not authenticate.
    const partial = await second.send("PLZ 50667", change);
    assert.deepEqual([partial.type, partial.awaiting], ["workflow_prompt", "kundennummer"]);
    assert.equal((await second.send("Kundennummer 48213", change)).type, "workflow_on_hold");
    await second.stop();

    // A completed authentication and the held workflow survive.
    const third = await startServer(t);
    assert.equal((await third.send("jetzt ändern", change)).type, "abschlag_changed");
    assert.equal(await createPgPersistence(db.pool).abschlag.getScheduledAbschlag("48213"), 90);
  });

  it("expires idle conversations and removes them, but not their operations", async (t) => {
    const server = await startServer(t);
    const done = (await server.send("Abschlag auf 90 Euro ändern")).conversationId!;
    await server.send("Kundennummer 48213 PLZ 50667", done);
    const held = (await server.send("Abschlag auf 95 Euro ändern")).conversationId!;
    await server.send("Kundennummer 48213", held);
    const age = (minutes: number) =>
      db.pool.query("UPDATE conversations SET updated_at = now() - make_interval(mins => $1)", [minutes]);

    const { store, checkDatabase } = createPgPersistence(db.pool);
    await checkDatabase();
    await age(29);
    assert.notEqual(await store.get(held), undefined);
    await age(30);
    assert.equal(await store.get(held), undefined);
    assert.equal(await count("conversations"), 2);
    // The next save removes what has expired.
    await store.set("00000000-0000-4000-8000-000000000001", {
      state: { status: "idle" },
      history: [],
      chatContext: [],
      summary: "",
      pendingSummary: [],
    });
    assert.deepEqual(
      [await count("conversations"), await count("operations"), await count("scheduled_changes")],
      [1, 1, 1],
    );
  });

  it("recognises after a restart an operation whose conversation was never saved", async (t) => {
    const { store } = createPgPersistence(db.pool);
    let failSave = false;
    const first = await startServer(t, {
      store: {
        get: store.get,
        set: async (conversationId, record) => {
          if (failSave) throw new Error("store broke");
          await store.set(conversationId, record);
        },
      },
    });
    const id = (await first.send("Abschlag auf 90 Euro ändern")).conversationId!;
    failSave = true;
    assert.equal((await first.send("Kundennummer 48213 PLZ 50667", id)).type, "abschlag_changed");
    await first.stop();

    const second = await startServer(t);
    const next = await second.send("abbrechen", id);
    assert.equal(next.type, "abschlag_changed");
    assert.ok(next.reply!.startsWith(WORKFLOW_MESSAGES.alreadyExecuted));
    assert.deepEqual([await count("operations"), await count("scheduled_changes")], [1, 1]);
    assert.equal((await store.get(id))?.state.status, "idle");
  });
});
