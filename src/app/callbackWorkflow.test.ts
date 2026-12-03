import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IDLE } from "../conversation/state";
import type { WorkflowInterpreter } from "../llm/workflowInterpreter";
import { WorkflowInterpreterError } from "../llm/workflowInterpreter";
import { MAX_AUTH_ATTEMPTS } from "../workflow/credentials";
import { IdempotencyConflictError } from "./abschlagService";
import { CALLBACK_MESSAGES } from "./callbackMessages";
import { createInMemoryCallbackService } from "./callbackService";
import type { ChatTurn } from "./chat";
import { createConversation } from "./testing/conversation";
import { WORKFLOW_MESSAGES } from "./workflowMessages";

// Lifecycle behavior shared with the Abschlag workflow (cancel, resume, FAQ interruptions) is covered by the
// existing workflow tests through the engine; this file covers what is specific to the callback workflow.

const GOOD = "Kundennummer 48213, PLZ 50667";

function setup(interpret?: WorkflowInterpreter) {
  const c = createConversation({
    route: async () => ({ intent: "SCHEDULE_CALLBACK" }),
    ...(interpret ? { interpret } : {}),
  });
  return { say: c.say, callback: { scheduledCallbacks: c.callbacks }, events: c.events, abschlag: c.abschlag, state: () => c.state };
}

describe("SCHEDULE_CALLBACK workflow", () => {
  it("collects topic, window and credentials over several turns and registers one callback", async () => {
    const { say, callback, events, abschlag, state } = setup();
    assert.equal((await say("Ich möchte einen Rückruf zum Tarif")).response.type, "workflow_prompt");
    assert.deepEqual((await say("nachmittags")).response, {
      type: "workflow_prompt",
      reply: "Bitte geben Sie Ihre Kundennummer an.",
      awaiting: "kundennummer",
    });
    await say("48213");
    const done = await say("50667");
    assert.equal(done.response.type, "callback_scheduled");
    assert.equal(done.state, IDLE);
    assert.deepEqual(done.account, { verified: true, kundennummer: "48213", abschlag: 80 });
    assert.deepEqual(callback.scheduledCallbacks, [
      { kind: "callback_scheduled", customerId: "48213", topic: "Tarif", window: "nachmittags", operationId: "op-1" },
    ]);
    assert.deepEqual(abschlag.appliedEffects, [], "the Abschlag service is untouched");
    assert.equal(state(), IDLE);
    // Privacy: no log line carries a credential or the message text.
    assert.ok(!JSON.stringify(events).match(/48213|50667|Tarif|nachmittags/));
  });

  it("completes in one turn when everything is in the first message", async () => {
    const { say, callback } = setup();
    const turn = await say(`Rückruf zum Thema Rechnung am Vormittag, ${GOOD}`);
    assert.equal(turn.response.type, "callback_scheduled");
    assert.equal(callback.scheduledCallbacks[0]?.topic, "Rechnung");
    assert.equal(callback.scheduledCallbacks[0]?.window, "vormittags");
  });

  it("ends after repeated failed authentication without registering anything", async () => {
    const { say, callback } = setup();
    await say("Rückruf zum Tarif, vormittags");
    let last: ChatTurn | undefined;
    for (let attempt = 0; attempt < MAX_AUTH_ATTEMPTS; attempt++) last = await say("Kundennummer 48213, PLZ 11111");
    assert.equal(last?.response.type, "authentication_failed");
    assert.equal(last?.state, IDLE);
    assert.deepEqual(callback.scheduledCallbacks, []);
  });

  it("does not register while on hold, and does so once on an explicit go-ahead", async () => {
    const { say, callback } = setup();
    const held = await say(`Rückruf zum Tarif nachmittags, bitte noch warten. ${GOOD}`);
    assert.equal(held.response.type, "workflow_on_hold");
    assert.deepEqual(callback.scheduledCallbacks, []);
    assert.equal((await say("jetzt ausführen")).response.type, "callback_scheduled");
    assert.equal(callback.scheduledCallbacks.length, 1);
  });

  it("neither authenticates nor registers when the interpreter fails on an unresolved message", async () => {
    const failing: WorkflowInterpreter = async () => {
      throw new WorkflowInterpreterError("down", { category: "timeout" });
    };
    const { say, callback, state } = setup(failing);
    await say("Rückruf zum Tarif nachmittags");
    // An unassignable extra number makes the message ambiguous; the interpreter is needed and unavailable.
    const turn = await say(`${GOOD} und 100`);
    assert.notEqual(turn.response.type, "callback_scheduled");
    assert.deepEqual(callback.scheduledCallbacks, []);
    assert.equal(state().status, "active");
  });

  it("uses a value the model proposes only if the message names it, and never from a question", async () => {
    const proposing: WorkflowInterpreter = async () => ({ kind: "SLOT_VALUES", values: { topic: "Tarif", window: "vormittags" } });
    const { say } = setup(proposing);
    await say("Ich möchte einen Rückruf");
    // Neither value appears in the message: both are discarded and the topic is asked again.
    const unnamed = await say("Ja, bitte, Folgendes: ähm");
    assert.equal(unnamed.response.type === "workflow_prompt" && unnamed.response.awaiting, "topic");
    // A question that mentions a topic does not set it either.
    const question = await say("Was kostet der Tarif?");
    assert.notEqual(question.response.type, "callback_scheduled");
    assert.equal(question.response.type === "workflow_prompt" && question.response.awaiting, "topic");
  });

  it("never takes one number as both Kundennummer and PLZ", async () => {
    const proposing: WorkflowInterpreter = async () => ({ kind: "SLOT_VALUES", values: { kundennummer: "48213", plz: "48213" } });
    const { say, events, state, callback } = setup(proposing);
    await say("Rückruf zum Tarif nachmittags");
    await say("Ich glaube, es war 48213, oder so ähnlich");
    const current = state();
    assert.ok(current.status === "active");
    assert.deepEqual(current.workflow.credentials, { status: "collecting", kundennummer: null, plz: null });
    assert.ok(events.some((e) => e.event === "workflow.candidate_discarded" && e.fields.reason === "conflict"));
    assert.deepEqual(callback.scheduledCallbacks, []);
  });

  it("explains an invalid credential and asks for it again", async () => {
    const { say, callback } = setup();
    await say("Rückruf zum Tarif nachmittags");
    const turn = await say("Meine PLZ ist 123");
    assert.deepEqual(turn.response, { type: "workflow_prompt", reply: WORKFLOW_MESSAGES.invalid.plz, awaiting: "plz" });
    assert.deepEqual(callback.scheduledCallbacks, []);
  });

  it("asks to separate a general question from a labelled credential, applying neither", async () => {
    const { say, state, callback } = setup(async () => ({ kind: "GENERAL" }));
    await say("Rückruf zum Tarif nachmittags");
    const before = state();
    const turn = await say("Meine Kundennummer ist 48213, was ist eigentlich eine Wärmepumpe?");
    assert.equal(turn.response.type, "clarification");
    assert.ok(turn.response.reply.startsWith(CALLBACK_MESSAGES.mixedIntent));
    assert.deepEqual(state(), before);
    assert.deepEqual(callback.scheduledCallbacks, []);
  });
});

describe("in-memory callback service", () => {
  it("applies an operation once and rejects a different request under the same operationId", async () => {
    const service = createInMemoryCallbackService();
    const input = { customerId: "48213", topic: "Tarif", window: "vormittags", operationId: "op" } as const;
    const first = await service.scheduleCallback(input);
    assert.equal(await service.scheduleCallback(input), first);
    assert.equal(service.scheduledCallbacks.length, 1);
    await assert.rejects(service.scheduleCallback({ ...input, window: "nachmittags" }), IdempotencyConflictError);
  });
});
