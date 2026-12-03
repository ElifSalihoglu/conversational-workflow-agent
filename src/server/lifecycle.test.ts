import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";
import { createInMemoryAbschlagService } from "../app/abschlagService";
import { createInMemoryConversationStore, CONVERSATION_IDLE_TIMEOUT_MS } from "../conversation/store";
import { createChatServer, type ChatServerDependencies } from "./server";
import { createShutdown } from "./shutdown";

const MINUTE = 60_000;

async function setup(t: TestContext, dependencies: ChatServerDependencies = {}) {
  const server = createChatServer({
    route: async (message) =>
      message.includes("Abschlag") ? { intent: "CHANGE_ABSCHLAG", requestedAmount: 90 } : { intent: "UNSUPPORTED" },
    interpret: null,
    converse: null,
    ...dependencies,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = async (message: string, conversationId?: string, signal?: AbortSignal) => {
    const res = await fetch(`${url}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, conversationId }),
      ...(signal ? { signal } : {}),
    });
    return (await res.json()) as Record<string, unknown> & { conversationId: string };
  };
  const health = async () => {
    const res = await fetch(`${url}/health`);
    return [res.status, await res.json()];
  };
  return { server, send, health };
}

/** A router that holds every turn until released. */
function heldRoute() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const entered = new Promise<void>((resolve) => (reached = resolve));
  const route: NonNullable<ChatServerDependencies["route"]> = async () => {
    reached();
    await released;
    return { intent: "UNSUPPORTED" };
  };
  return { route, entered, release };
}

describe("server lifecycle", () => {
  beforeEach(() => {
    mock.method(console, "log", () => {});
    mock.method(console, "error", () => {});
  });
  afterEach(() => mock.restoreAll());

  it("ends an idle session with its authentication and workflow, but keeps applied operations", async (t) => {
    let time = 0;
    const abschlag = createInMemoryAbschlagService();
    const { send } = await setup(t, { abschlag, store: createInMemoryConversationStore({ now: () => time }) });
    const credentials = "Kundennummer 48213 PLZ 50667";
    assert.equal((await send(`Abschlag auf 90 Euro ändern, ${credentials}`)).type, "abschlag_changed");
    const { conversationId, type } = await send(`Abschlag auf 95 Euro ändern, aber noch nicht ausführen. ${credentials}`);
    assert.equal(type, "workflow_on_hold");

    // Every saved turn starts the timeout again.
    for (let i = 0; i < 2; i++) {
      time += CONVERSATION_IDLE_TIMEOUT_MS - MINUTE;
      assert.equal((await send("Hallo", conversationId)).conversationId, conversationId);
    }
    time += CONVERSATION_IDLE_TIMEOUT_MS;
    const expired = await send("jetzt ändern", conversationId);
    assert.notEqual(expired.conversationId, conversationId);
    assert.deepEqual([expired.type, expired.account], ["fallback", { verified: false }]);
    assert.deepEqual(abschlag.appliedEffects.map((effect) => effect.kind), ["change_scheduled"]);
    assert.equal(await abschlag.getScheduledAbschlag("48213"), 90);
  });

  it("removes expired conversations while saving others", async () => {
    let time = 0;
    const store = createInMemoryConversationStore({ now: () => time });
    const record = { state: { status: "idle" }, history: [], chatContext: [], summary: "", pendingSummary: [] } as const;
    await store.set("old", record);
    time = CONVERSATION_IDLE_TIMEOUT_MS;
    await store.set("new", record);
    // Turning the clock back shows that the record is gone, not merely hidden.
    time = 0;
    assert.deepEqual([await store.get("old"), await store.get("new")], [undefined, record]);
  });

  it("reports health, including database readiness when there is a database", async (t) => {
    const cases: [ChatServerDependencies, number, object][] = [
      [{}, 200, { status: "ok" }],
      [{ checkDatabase: async () => {} }, 200, { status: "ok", database: "ok" }],
      [
        { checkDatabase: async () => Promise.reject(new Error("password=secret")) },
        503,
        { status: "unavailable", database: "unavailable" },
      ],
    ];
    for (const [dependencies, status, body] of cases) {
      assert.deepEqual(await (await setup(t, dependencies)).health(), [status, body]);
    }
  });

  it("finishes running turns before closing resources, also after the client has gone", async (t) => {
    for (const clientLeaves of [false, true]) {
      const { route, entered, release } = heldRoute();
      const { server, send, health } = await setup(t, { route });
      const client = new AbortController();
      const reply = send("Frage", undefined, client.signal).then((body) => body.type, () => "aborted");
      await entered;
      if (clientLeaves) client.abort();

      let closed = false;
      const stopped = createShutdown(server, [async () => void (closed = true)])();
      await assert.rejects(health(), "no new requests are accepted");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(closed, false);

      release();
      assert.equal(await reply, clientLeaves ? "aborted" : "fallback");
      assert.equal(await stopped, true);
      assert.equal(closed, true);
    }
  });

  it("gives up on a turn that never ends", async (t) => {
    const { route, entered } = heldRoute();
    const { server, send } = await setup(t, { route });
    const reply = send("Frage").catch(() => "dropped");
    await entered;
    assert.equal(await createShutdown(server, [], 50)(), false);
    assert.equal(await reply, "dropped");
  });
});
