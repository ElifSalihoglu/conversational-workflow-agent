import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";
import { createInMemoryAbschlagService } from "../app/abschlagService";
import { createChatServer, type ChatServerDependencies } from "./server";

type Reply = { status: number; retryAfter: string | null; body: Record<string, unknown> };

async function setup(t: TestContext, dependencies: ChatServerDependencies) {
  let time = 0;
  const abschlag = createInMemoryAbschlagService();
  const server = createChatServer({
    route: async (message) =>
      message.includes("Rückruf")
        ? { intent: "SCHEDULE_CALLBACK" }
        : { intent: "CHANGE_ABSCHLAG", requestedAmount: 90 },
    interpret: null,
    converse: null,
    abschlag,
    now: () => time,
    ...dependencies,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat`;

  const send = async (message: string, conversationId?: string): Promise<Reply> => {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },  body: JSON.stringify({ message, conversationId }) });
    return { status: res.status, retryAfter: res.headers.get("Retry-After"), body: (await res.json()) as Reply["body"] };
  };
  const start = async (message = "Abschlag auf 90 Euro ändern") => String((await send(message)).body.conversationId);

  return { abschlag, send, start, advance: (ms: number) => void (time += ms) };
}

function assertTooMany(reply: Reply, code: string, retryAfter: string) {
  assert.equal(reply.status, 429);
  assert.equal(reply.body.code, code);
  assert.equal(reply.retryAfter, retryAfter);
}

describe("abuse protection", () => {
  beforeEach(() => {
    mock.method(console, "log", () => {});
    mock.method(console, "error", () => {});
  });
  afterEach(() => mock.restoreAll());

  it("limits the requests of a client per window", async (t) => {
    const { send, advance } = await setup(t, { limits: { requestsPerWindow: 2, requestWindowMs: 60_000 } });
    assert.equal((await send("Hallo")).status, 200);
    assert.equal((await send("")).status, 400); // invalid requests count too
    advance(45_000);
    assertTooMany(await send("Hallo"), "rate_limited", "15");
    // Rejected requests do not extend the wait.
    advance(15_000);
    assert.equal((await send("Hallo")).status, 200);
  });

  it("limits failed authentications across conversations and both workflows", async (t) => {
    const { abschlag, send, start, advance } = await setup(t, {
      limits: { authFailuresPerWindow: 3, authWindowMs: 60_000 },
    });
    const ids = [await start(), await start(), await start("Bitte Rückruf"), await start(), await start()];
    const wrong = "Kundennummer 48213 PLZ 11111";

    const parallel = await Promise.all(ids.map((id) => send(wrong, id)));
    assert.equal(parallel.filter((reply) => reply.body.type === "authentication_failed").length, 3);
    parallel.filter((reply) => reply.status !== 200).forEach((reply) => assertTooMany(reply, "auth_throttled", "60"));

    const correct = "Kundennummer 48213 PLZ 50667";
    const id = await start();
    for (const conversation of [id, await start("Bitte Rückruf")]) {
      assertTooMany(await send(correct, conversation), "auth_throttled", "60");
    }
    assert.equal(abschlag.appliedEffects.length, 0);
    // Turns that need no authentication still work.
    assert.equal((await send("abbrechen", ids[0])).body.type, "workflow_cancelled");

    // Nothing of a throttled turn was saved: the same message works once the window has ended.
    advance(60_000);
    assert.equal((await send(correct, id)).body.type, "abschlag_changed");
  });

  it("caps the turns running at once and frees the slot after success or failure", async (t) => {
    let finish!: (error?: Error) => void;
    let reached!: () => void;
    const { send } = await setup(t, {
      limits: { maxConcurrentTurns: 1 },
      route: async (message) => {
        if (message === "halten") {
          await new Promise<void>((resolve, reject) => {
            finish = (error) => (error ? reject(error) : resolve());
            reached();
          });
        }
        return { intent: "UNSUPPORTED" };
      },
    });
    for (const [error, status] of [[undefined, 200], [new Error("route broke"), 500]] as const) {
      const entered = new Promise<void>((resolve) => (reached = resolve));
      const running = send("halten");
      await entered;
      assertTooMany(await send("Frage"), "server_busy", "1");
      finish(error);
      assert.equal((await running).status, status);
      assert.equal((await send("Frage")).status, 200);
    }
  });
});
