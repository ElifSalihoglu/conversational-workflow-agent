import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";
import { createInMemoryAbschlagService, type AbschlagService } from "../app/abschlagService";
import { createInMemoryCallbackService } from "../app/callbackService";
import { WORKFLOW_MESSAGES } from "../app/workflowMessages";
import { createInMemoryConversationStore } from "../conversation/store";
import { createChatServer, type ChatServerDependencies } from "./server";

const CREDENTIALS = "Kundennummer 48213 PLZ 50667";

async function setup(t: TestContext, dependencies: ChatServerDependencies = {}) {
  const memory = createInMemoryConversationStore();
  let failSave = false;
  const abschlag = createInMemoryAbschlagService();
  const callback = createInMemoryCallbackService();
  const server = createChatServer({
    route: async (message) =>
      message.includes("Rückruf")
        ? { intent: "SCHEDULE_CALLBACK" }
        : { intent: "CHANGE_ABSCHLAG", requestedAmount: 90 },
    interpret: null,
    converse: null,
    abschlag,
    callback,
    store: {
      get: memory.get,
      set: async (conversationId, record) => {
        if (failSave) {
          failSave = false;
          throw new Error("store broke");
        }
        await memory.set(conversationId, record);
      },
    },
    ...dependencies,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat`;

  const send = async (message: string, conversationId?: string) => {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },  body: JSON.stringify({ message, conversationId }) });
    return { status: res.status, body: (await res.json()) as Record<string, string> };
  };

  return { abschlag, callback, send, failNextSave: () => void (failSave = true) };
}

describe("recovery after an applied operation", () => {
  beforeEach(() => {
    mock.method(console, "log", () => {});
    mock.method(console, "error", () => {});
  });
  afterEach(() => mock.restoreAll());

  it("reports the operation although saving failed, and does not claim a later cancellation", async (t) => {
    const { abschlag, callback, send, failNextSave } = await setup(t);
    const cases = [
      ["Abschlag auf 90 Euro ändern", "abschlag_changed"],
      ["Rückruf zum Tarif nachmittags", "callback_scheduled"],
    ] as const;
    for (const [request, type] of cases) {
      const id = (await send(request)).body.conversationId;
      failNextSave();
      const executed = await send(CREDENTIALS, id);
      assert.deepEqual([executed.status, executed.body.type], [200, type]);

      const next = (await send("abbrechen", id)).body;
      assert.equal(next.type, type);
      assert.equal(next.reply, `${WORKFLOW_MESSAGES.alreadyExecuted} ${executed.body.reply}`);
      // The workflow has ended: the following message is handled normally again.
      assert.equal((await send("Hallo", id)).body.type, "small_talk");
    }
    assert.equal(abschlag.appliedEffects.length, 1);
    assert.equal(callback.scheduledCallbacks.length, 1);
  });

  it("recognises an operation whose confirmation was lost, instead of rejecting a changed request", async (t) => {
    const inner = createInMemoryAbschlagService();
    const lossy: AbschlagService = {
      ...inner,
      changeAbschlag: async (input) => {
        await inner.changeAbschlag(input);
        throw new Error("connection lost after commit");
      },
    };
    const { send } = await setup(t, { abschlag: lossy });
    const id = (await send("Abschlag auf 90 Euro ändern")).body.conversationId;
    assert.equal((await send(CREDENTIALS, id)).status, 500);

    const next = await send("doch auf 100 Euro", id);
    assert.deepEqual([next.status, next.body.type, next.body.newAmount], [200, "abschlag_changed", 90]);
    assert.equal(inner.appliedEffects.length, 1);
  });
});
