import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";
import { createInMemoryAbschlagService } from "../app/abschlagService";
import { createInMemoryConversationStore, type ConversationStore } from "../conversation/store";
import type { WorkflowInterpreter } from "../llm/workflowInterpreter";
import { createChatServer } from "./server";

/** A question next to labelled credentials needs the interpreter, so the turn can be held there. */
const guess = (plz: string) => `Kundennummer 48213 PLZ ${plz}, stimmt das?`;
const CORRECT = "50667";
const WRONG = "11111";

type Reply = { status: number; body: Record<string, unknown> };

async function setup(t: TestContext, store: ConversationStore = createInMemoryConversationStore()) {
  /** What the next interpreter call does; every later one answers at once. */
  let next: (() => Promise<void>) | undefined;
  const interpret: WorkflowInterpreter = async () => {
    const behaviour = next;
    next = undefined;
    await behaviour?.();
    return { kind: "UNCLEAR" };
  };
  const abschlag = createInMemoryAbschlagService();
  const server = createChatServer({
    route: async () => ({ intent: "CHANGE_ABSCHLAG", requestedAmount: 90 }),
    interpret,
    converse: null,
    abschlag,
    store,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  /** Releases still held turns, so a failed assertion cannot leave the server open. */
  const releases: (() => void)[] = [];
  t.after(() => {
    releases.forEach((release) => release());
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat`;

  const send = async (message: string, conversationId?: string): Promise<Reply> => {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },  body: JSON.stringify({ message, conversationId }) });
    return { status: res.status, body: (await res.json()) as Reply["body"] };
  };
  const start = async () => String((await send("Abschlag auf 90 Euro ändern")).body.conversationId);

  /** Starts a turn and keeps it running inside the interpreter until `release` is called. */
  const hold = async (message: string, conversationId: string) => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const entered = new Promise<void>((resolve) => (reached = resolve));
    releases.push(release);
    next = () => (reached(), released);
    const reply = send(message, conversationId);
    await entered;
    return { release, reply };
  };

  const failNextInterpretation = () => {
    next = () => Promise.reject(new Error("interpreter broke"));
  };

  return { abschlag, send, start, hold, failNextInterpretation };
}

function assertBusy({ status, body }: Reply) {
  assert.equal(status, 409);
  assert.equal(body.code, "conversation_busy");
  assert.deepEqual(Object.keys(body).sort(), ["code", "error"]);
}

describe("conversation concurrency", () => {
  beforeEach(() => {
    mock.method(console, "log", () => {});
    mock.method(console, "error", () => {});
  });
  afterEach(() => mock.restoreAll());

  it("does not let parallel guesses get around the authentication lock", async (t) => {
    const { abschlag, send, start, hold } = await setup(t);
    const id = await start();
    const first = await hold(guess(WRONG), id);

    const parallel = await Promise.all([WRONG, WRONG, WRONG, CORRECT].map((plz) => send(guess(plz), id)));
    parallel.forEach(assertBusy);
    // A rejected request does not free the running turn's lock.
    assertBusy(await send(guess(CORRECT), id));

    first.release();
    assert.equal((await first.reply).body.type, "authentication_failed");
    // Only the first guess counted: two more are possible, and the third failure locks.
    assert.equal((await send(guess(WRONG), id)).body.canRetry, true);
    assert.equal((await send(guess(WRONG), id)).body.canRetry, false);
    assert.equal(abschlag.appliedEffects.length, 0);
  });

  it("never confirms a cancellation while a turn that may execute is running", async (t) => {
    const { abschlag, send, start, hold } = await setup(t);
    const id = await start();
    const other = await start();
    const running = await hold(guess(CORRECT), id);

    assertBusy(await send("abbrechen", id));
    // Other conversations are independent.
    assert.equal((await send("abbrechen", other)).body.type, "workflow_cancelled");
    assert.equal((await send("Abschlag ändern")).status, 200);

    running.release();
    assert.equal((await running.reply).body.type, "abschlag_changed");
    assert.equal(abschlag.appliedEffects.length, 1);
  });

  it("releases the lock when a turn or saving its state fails", async (t) => {
    const memory = createInMemoryConversationStore();
    let failSave = false;
    const { send, start, failNextInterpretation } = await setup(t, {
      get: memory.get,
      set: async (conversationId, record) => {
        if (failSave) {
          failSave = false;
          throw new Error("store broke");
        }
        await memory.set(conversationId, record);
      },
    });
    const id = await start();
    const failures = [failNextInterpretation, () => void (failSave = true)];
    for (const arrange of failures) {
      arrange();
      assert.equal((await send(guess(WRONG), id)).status, 500);
      assert.equal((await send("Hallo", id)).status, 200);
    }
  });
});
