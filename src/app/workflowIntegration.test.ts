import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { IDLE, type ConversationState } from "../conversation/state";
import type { Router } from "../llm/router";
import { createChatServer } from "../server/server";
import { createInMemoryAbschlagService } from "./abschlagService";
import { createInMemoryCallbackService, type CallbackService } from "./callbackService";
import { handleChatMessage } from "./chat";
import { createConversation } from "./testing/conversation";

// Integration of the two workflows on one engine, registry and set of services. Per-workflow behavior is covered
// by the Abschlag tests and callbackWorkflow.test.ts; this file covers what only their combination can break.

const GOOD = "Kundennummer 48213, PLZ 50667";

/** Routes by wording, like the real router would: a callback wish or an Abschlag change. */
const route: Router = async (message) =>
  /rückruf/i.test(message)
    ? { intent: "SCHEDULE_CALLBACK" }
    : /abschlag/i.test(message)
      ? { intent: "CHANGE_ABSCHLAG", requestedAmount: 90 }
      : { intent: "UNSUPPORTED" };

function setup(callback?: CallbackService) {
  const c = createConversation({ route, ...(callback ? { callback } : {}) });
  return { say: c.say, deps: c.deps, abschlag: c.abschlag, routed: c.routerCalls, state: () => c.state };
}

const activeType = (state: ConversationState) => (state.status === "active" ? state.workflow.type : null);

describe("module boundaries", () => {
  const importsOf = (path: string) =>
    [...readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8").matchAll(/from "([^"]+)"/g)].map(
      (match) => match[1] ?? "",
    );
  const concrete = /(^|\/)(abschlag|callback)/i;

  it("keeps the engine, registry, shared interpreter and orchestrator free of concrete workflows", () => {
    for (const file of [
      "../workflow/engine.ts",
      "../workflow/registry.ts",
      "../workflow/credentials.ts",
      "../workflow/cues.ts",
      "../llm/workflowInterpreter.ts",
      "./chat.ts",
    ]) {
      assert.deepEqual(importsOf(file).filter((specifier) => concrete.test(specifier)), [], file);
    }
  });

  it("lets the contracts name concrete workflows only as state types", () => {
    const named = importsOf("../workflow/types.ts").filter((specifier) => concrete.test(specifier) || specifier.endsWith("conversation/state"));
    assert.deepEqual(named, ["../conversation/state"]);
  });
});

describe("two workflows on one engine", () => {
  it("keeps an active workflow: a request for the other workflow neither starts it nor leaks values", async () => {
    const { say, abschlag, routed, state } = setup();
    await say("Ich möchte meinen Abschlag auf 90 Euro ändern");
    const other = await say("Ich möchte einen Rückruf zum Tarif am Vormittag");
    assert.equal(activeType(state()), "CHANGE_ABSCHLAG");
    assert.notEqual(other.response.type, "callback_scheduled");
    assert.equal(routed.length, 1, "the router is not consulted inside a workflow");
    const done = await say(GOOD);
    assert.equal(done.response.type, "abschlag_changed");
    assert.equal(abschlag.appliedEffects.length, 1);
  });

  it("keeps a callback in progress free of Abschlag amounts and effects", async () => {
    const callback = createInMemoryCallbackService();
    const { say, abschlag, state } = setup(callback);
    await say("Ich möchte einen Rückruf zum Tarif");
    await say("Ich möchte meinen Abschlag auf 90 Euro ändern");
    assert.equal(activeType(state()), "SCHEDULE_CALLBACK");
    assert.deepEqual(abschlag.appliedEffects, []);
    const done = await say(`nachmittags, ${GOOD}`);
    assert.equal(done.response.type, "callback_scheduled");
    assert.equal(callback.scheduledCallbacks.length, 1);
    assert.deepEqual(abschlag.appliedEffects, [], "an Abschlag was never requested");
  });

  it("cancelling discards collected values: nothing runs and the next workflow starts clean", async () => {
    const callback = createInMemoryCallbackService();
    const { say, state } = setup(callback);
    await say("Ich möchte einen Rückruf zum Tarif, vormittags");
    await say("Kundennummer 48213");
    const cancelled = await say("abbrechen");
    assert.equal(cancelled.response.type, "workflow_cancelled");
    assert.equal(state(), IDLE);
    await say("Ich möchte meinen Abschlag ändern");
    const fresh = state();
    assert.ok(fresh.status === "active" && fresh.workflow.type === "CHANGE_ABSCHLAG");
    assert.deepEqual(fresh.workflow.credentials, { status: "collecting", kundennummer: null, plz: null });
    assert.equal(fresh.workflow.operationId, "op-2", "a new operation, not the cancelled one");
    assert.deepEqual(callback.scheduledCallbacks, []);
  });

  it("does not run an authenticated callback that is on hold and then cancelled", async () => {
    const callback = createInMemoryCallbackService();
    const { say, state } = setup(callback);
    const held = await say(`Ich möchte einen Rückruf zum Tarif nachmittags, bitte noch warten. ${GOOD}`);
    assert.equal(held.response.type, "workflow_on_hold");
    assert.equal(held.account?.verified, true);
    await say("abbrechen");
    assert.equal(state(), IDLE);
    assert.equal((await say("jetzt ausführen")).response.type, "fallback", "nothing is left to release");
    assert.deepEqual(callback.scheduledCallbacks, []);
  });

  it("registers a callback once when the failed final turn is retried from the same state", async () => {
    const inner = createInMemoryCallbackService();
    let failures = 1;
    const flaky: CallbackService & { scheduledCallbacks: typeof inner.scheduledCallbacks } = {
      scheduledCallbacks: inner.scheduledCallbacks,
      findOperation: inner.findOperation,
      scheduleCallback: async (input) => {
        if (failures-- > 0) throw new Error("storage unavailable");
        return inner.scheduleCallback(input);
      },
    };
    const { deps } = setup(flaky);
    const first = await handleChatMessage("Ich möchte einen Rückruf zum Tarif nachmittags", IDLE, deps);
    const ready = (await handleChatMessage("Kundennummer 48213", first.state, deps)).state;
    await assert.rejects(handleChatMessage("PLZ 50667", ready, deps), /storage unavailable/);
    // The server keeps the previous state on error; the client sends the same turn again.
    const retried = await handleChatMessage("PLZ 50667", ready, deps);
    assert.equal(retried.response.type, "callback_scheduled");
    assert.deepEqual(
      inner.scheduledCallbacks.map(({ operationId }) => operationId),
      ["op-1"],
    );
  });
});

describe("server wiring", () => {
  const callback = createInMemoryCallbackService();
  // interpret: null keeps the real LLM interpreter out of the test.
  const server = createChatServer({ route, abschlag: createInMemoryAbschlagService(), callback, interpret: null, converse: null });
  let baseUrl = "";

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.close();
  });

  const post = async (message: string, conversationId: string | null) => {
    const response = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, conversationId }),
    });
    return (await response.json()) as { conversationId: string; type: string; reply: string; account?: unknown };
  };

  it("keeps the callback service across requests of a conversation and registers once", async () => {
    const first = await post("Ich möchte einen Rückruf zum Tarif nachmittags", null);
    assert.equal(first.type, "workflow_prompt");
    const second = await post(GOOD, first.conversationId);
    assert.equal(second.type, "callback_scheduled");
    assert.deepEqual(second.account, { verified: true, kundennummer: "48213", abschlag: 80 });
    assert.equal(callback.scheduledCallbacks.length, 1);
  });
});
