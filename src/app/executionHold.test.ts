/*
 * "Complete information" is not "permission to execute". A customer can ask
 * the agent to wait ("bitte noch nichts ändern"); the workflow then keeps
 * everything it collected, may authenticate, but runs no side effect until
 * an explicit go-ahead ("jetzt ändern"). Fake router and interpreter; no LLM.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appendExchange, type ConversationMessage } from "../conversation/history";
import { IDLE, type ChangeAbschlagWorkflow, type ConversationState } from "../conversation/state";
import { FAQ } from "../data/faq";
import type { RouteDecision } from "../llm/router";
import type { WorkflowContext, WorkflowInterpretation } from "../llm/workflowInterpreter";
import type { LogFields } from "../observability/logger";
import { createInMemoryAbschlagService, type AbschlagService } from "./abschlagService";
import { WORKFLOW_MESSAGES } from "./workflowMessages";
import { handleChatMessage, type ChatDependencies, type ChatTurn } from "./chat";
import { executionCue } from "../workflow/cues";

const START_90 = "Ich möchte meinen Abschlag auf 90 Euro ändern.";
const changeTo = (requestedAmount: number | null): RouteDecision => ({ intent: "CHANGE_ABSCHLAG", requestedAmount });

type Interpret = (message: string, context: WorkflowContext) => WorkflowInterpretation;

/** Mimics the model for the reproduction; anything else is UNCLEAR. */
const reproductionInterpreter: Interpret = (message) => {
  if (message.startsWith("Ab wann")) return { kind: "FAQ", faqId: "abschlag-effective-date" };
  if (message.startsWith("48213, aber")) return { kind: "SLOT_VALUES", values: { kundennummer: "48213", amount: 95 } };
  return { kind: "UNCLEAR" };
};

function spyService() {
  const inner = createInMemoryAbschlagService();
  const calls: string[] = [];
  const service: AbschlagService = {
    changeAbschlag: async (input) => {
      calls.push(`changeAbschlag:${input.requestedAmount}`);
      return inner.changeAbschlag(input);
    },
    requestEmployeeCallback: async (input) => {
      calls.push(`requestEmployeeCallback:${input.requestedAmount}`);
      return inner.requestEmployeeCallback(input);
    },
    getScheduledAbschlag: (customerId) => inner.getScheduledAbschlag(customerId),
  };
  return { service, calls, inner };
}

async function converse(
  messages: readonly string[],
  interpret: Interpret = reproductionInterpreter,
  decide: (message: string) => RouteDecision = () => changeTo(90),
) {
  const spy = spyService();
  const interpreterCalls: string[] = [];
  const events: { event: string; fields: LogFields }[] = [];
  const record = (event: string, fields: LogFields = {}) => {
    events.push({ event, fields });
  };
  let operationCounter = 0;
  const deps: ChatDependencies = {
    route: async (m) => decide(m),
    abschlag: spy.service,
    interpret: async (m, context) => {
      interpreterCalls.push(m);
      return interpret(m, context);
    },
    newOperationId: () => `op-${++operationCounter}`,
    log: { info: record, error: record },
  };

  const turns: ChatTurn[] = [];
  let state: ConversationState = IDLE;
  let history: readonly ConversationMessage[] = [];
  for (const message of messages) {
    const turn = await handleChatMessage(message, state, deps, history);
    turns.push(turn);
    state = turn.state;
    history = appendExchange(history, message, turn.response.reply);
  }
  const last = turns.at(-1);
  assert.ok(last !== undefined);
  return {
    turns,
    last,
    serviceCalls: spy.calls,
    effects: spy.inner.appliedEffects,
    interpreterCalls,
    eventNames: events.map((e) => e.event),
  };
}

function workflowOf(state: ConversationState | undefined): ChangeAbschlagWorkflow {
  assert.ok(state?.status === "active", "expected an active workflow");
  return state.workflow;
}

const REPRODUCTION = [
  START_90,
  "Ab wann gilt der neue Abschlag?",
  "48213, aber eigentlich machen wir lieber 95 Euro",
  "Meine PLZ ist 50667, aber bitte noch nichts ändern.",
] as const;

describe("execution hold: reported reproduction", () => {
  it("authenticates on the final credential turn but runs no side effect", async () => {
    const run = await converse(REPRODUCTION);
    const [, faqTurn, correction, deferred] = run.turns;

    // Earlier turns behave as before.
    assert.equal(faqTurn?.response.type, "faq");
    assert.ok(faqTurn?.response.reply.startsWith(FAQ["abschlag-effective-date"].answer));
    assert.equal(workflowOf(correction?.state).requestedAmount, 95);

    assert.deepEqual(deferred?.response, {
      type: "workflow_on_hold",
      reply: `${WORKFLOW_MESSAGES.authenticated} ${WORKFLOW_MESSAGES.onHold(95)}`,
    });
    assert.deepEqual(deferred?.account, { verified: true, kundennummer: "48213", abschlag: 80 });
    assert.deepEqual(run.serviceCalls, [], "no change and no callback");
    assert.deepEqual(run.effects, []);
    assert.ok(run.eventNames.includes("authentication.result"));
    assert.ok(!run.eventNames.includes("abschlag.validation"), "the ±30 % decision is not even reached");
    assert.ok(run.eventNames.includes("workflow.execution_deferred"));
  });

  it("keeps the collected state: authenticated customer, 95 €, same operationId", async () => {
    const run = await converse(REPRODUCTION);
    assert.deepEqual(workflowOf(run.last.state), {
      type: "CHANGE_ABSCHLAG",
      requestedAmount: 95,
      credentials: { status: "authenticated", customerId: "48213" },
      failedAuthAttempts: 0,
      executionOnHold: true,
      operationId: "op-1",
    });
  });

  for (const goAhead of ["Okay, jetzt ändern.", "Ja, bitte ändern.", "Jetzt können Sie es ausführen.", "fortfahren"]) {
    it(`"${goAhead}" executes the prepared 95 € change exactly once`, async () => {
      const run = await converse([...REPRODUCTION, goAhead]);
      assert.deepEqual(run.last.response, {
        type: "abschlag_changed",
        reply: WORKFLOW_MESSAGES.changed(95),
        newAmount: 95,
      });
      assert.equal(run.last.state, IDLE);
      assert.deepEqual(run.serviceCalls, ["changeAbschlag:95"]);
      assert.equal(run.effects.length, 1);
      assert.equal(run.effects[0]?.operationId, "op-1", "the workflow's original operationId");
      assert.ok(run.eventNames.includes("workflow.execution_released"));
      assert.ok(!run.interpreterCalls.includes(goAhead), "the go-ahead is recognised in code, not by the LLM");
    });
  }
});

describe("execution hold: nothing but an explicit go-ahead releases it", () => {
  for (const message of ["Okay", "Danke", "Mach einfach.", "Jetzt bitte noch nicht ändern."]) {
    it(`"${message}" keeps the hold without any side effect`, async () => {
      // The fake model even claims the customer wants to cancel or provides values; neither releases the hold.
      const run = await converse([...REPRODUCTION, message], (m) =>
        reproductionInterpreter(m, {} as WorkflowContext).kind !== "UNCLEAR"
          ? reproductionInterpreter(m, {} as WorkflowContext)
          : { kind: "SLOT_VALUES", values: { amount: 95 } },
      );
      assert.equal(run.last.response.type === "workflow_on_hold" || run.last.response.type === "workflow_prompt", true);
      assert.equal(workflowOf(run.last.state).executionOnHold, true);
      assert.deepEqual(run.serviceCalls, []);
    });
  }

  it("a FAQ question while on hold is answered and followed by the on-hold notice", async () => {
    const run = await converse([...REPRODUCTION, "Wie wird der Abschlag berechnet?"], (m) =>
      m.includes("berechnet") ? { kind: "FAQ", faqId: "abschlag-calculation" } : reproductionInterpreter(m, {} as WorkflowContext),
    );
    assert.deepEqual(run.last.response, {
      type: "faq",
      reply: `${FAQ["abschlag-calculation"].answer}\n\n${WORKFLOW_MESSAGES.onHold(95)}`,
      faqId: "abschlag-calculation",
    });
    assert.equal(workflowOf(run.last.state).executionOnHold, true);
    assert.deepEqual(run.serviceCalls, []);
  });

  it("an amount correction while on hold is confirmed, stays on hold, and the go-ahead uses it", async () => {
    const run = await converse([...REPRODUCTION, "Doch lieber 100 Euro.", "Jetzt ändern"]);
    const correction = run.turns.at(-2);
    assert.deepEqual(correction?.response, {
      type: "workflow_on_hold",
      reply: `${WORKFLOW_MESSAGES.amountUpdated(100)} ${WORKFLOW_MESSAGES.onHold(100)}`,
    });
    assert.deepEqual(run.serviceCalls, ["changeAbschlag:100"]);
  });

  it("the ±30 % rule still decides after the go-ahead (80 → 150 escalates)", async () => {
    const run = await converse(
      ["Ich möchte meinen Abschlag auf 150 Euro ändern.", "48213", "50667, aber warten Sie bitte noch", "Okay, jetzt ändern."],
      // The unlabelled PLZ in a sentence goes to the interpreter for its value only.
      (m) => (m.startsWith("50667") ? { kind: "SLOT_VALUES", values: { plz: "50667" } } : { kind: "UNCLEAR" }),
      () => changeTo(150),
    );
    assert.equal(run.turns[2]?.response.type, "workflow_on_hold");
    assert.equal(run.last.response.type, "employee_callback");
    assert.deepEqual(run.serviceCalls, ["requestEmployeeCallback:150"]);
  });
});

describe("execution hold: defer before the information is complete", () => {
  it("'Bitte noch warten.' while the Kundennummer is asked for keeps the workflow and blocks execution later", async () => {
    const run = await converse([START_90, "Bitte noch warten.", "48213", "50667"]);
    const [, deferred] = run.turns;
    assert.deepEqual(deferred?.response, {
      type: "workflow_prompt",
      reply: `${WORKFLOW_MESSAGES.deferNoted} ${WORKFLOW_MESSAGES.ask.kundennummer}`,
      awaiting: "kundennummer",
    });
    assert.equal(workflowOf(deferred?.state).requestedAmount, 90);
    assert.deepEqual(run.interpreterCalls, [], "a defer phrase is never sent to the model (no CANCEL misreading)");
    assert.equal(run.last.response.type, "workflow_on_hold");
    assert.deepEqual(run.serviceCalls, []);
  });

  it("a defer request in the first message holds even with all values present", async () => {
    const run = await converse(
      ["Ich möchte meinen Abschlag auf 90 Euro ändern, aber noch nicht ausführen. Kundennummer 48213, PLZ 50667"],
      reproductionInterpreter,
    );
    assert.equal(run.last.response.type, "workflow_on_hold");
    assert.equal(workflowOf(run.last.state).credentials.status, "authenticated");
    assert.deepEqual(run.serviceCalls, []);
  });
});

describe("execution hold: cancel is not defer", () => {
  it("'Abbrechen' while on hold resets to idle with no side effect", async () => {
    const run = await converse([...REPRODUCTION, "Abbrechen"]);
    assert.deepEqual(run.last, {
      response: { type: "workflow_cancelled", reply: WORKFLOW_MESSAGES.cancelled },
      state: IDLE,
    });
    assert.deepEqual(run.serviceCalls, []);
  });

  it("'Abbrechen' resets while 'Bitte noch warten' preserves", async () => {
    const cancelled = await converse([START_90, "48213", "Abbrechen"]);
    const deferred = await converse([START_90, "48213", "Bitte noch warten"]);
    assert.equal(cancelled.last.state, IDLE);
    assert.deepEqual(workflowOf(deferred.last.state).credentials, { status: "collecting", kundennummer: "48213", plz: null });
    assert.equal(workflowOf(deferred.last.state).executionOnHold, true);
  });
});

describe("execution hold: unchanged behaviour", () => {
  it("the ordinary happy path executes immediately without a confirmation step", async () => {
    const run = await converse(["Ich möchte meinen Abschlag auf 95 Euro ändern.", "48213", "50667"], reproductionInterpreter, () =>
      changeTo(95),
    );
    assert.equal(run.last.response.type, "abschlag_changed");
    assert.deepEqual(run.serviceCalls, ["changeAbschlag:95"]);
    assert.ok(!run.eventNames.includes("workflow.execution_deferred"));
    assert.ok(run.turns.every((turn) => turn.response.type !== "workflow_on_hold"));
  });

  it("a retried go-ahead after a failure reuses the operationId and applies the change once", async () => {
    const inner = createInMemoryAbschlagService();
    let failNext = true;
    const flaky: AbschlagService = {
      changeAbschlag: async (input) => {
        const result = await inner.changeAbschlag(input);
        if (failNext) {
          failNext = false;
          throw new Error("timeout after commit");
        }
        return result;
      },
      requestEmployeeCallback: inner.requestEmployeeCallback,
      getScheduledAbschlag: inner.getScheduledAbschlag,
    };
    const deps: ChatDependencies = { route: async () => changeTo(90), abschlag: flaky, newOperationId: () => "op-hold" };

    let state: ConversationState = IDLE;
    for (const message of [START_90, "48213", "50667, aber bitte noch nichts ändern"]) {
      state = (await handleChatMessage(message, state, deps)).state;
    }
    assert.equal(workflowOf(state).executionOnHold, true);

    await assert.rejects(handleChatMessage("Okay, jetzt ändern.", state, deps));
    // The server keeps the previous (held) state on error; the client retries the same turn.
    const retried = await handleChatMessage("Okay, jetzt ändern.", state, deps);

    assert.equal(retried.response.type, "abschlag_changed");
    assert.deepEqual(inner.appliedEffects, [
      { kind: "change_scheduled", operationId: "op-hold", customerId: "48213", newAmount: 90 },
    ]);
  });
});

describe("executionCue", () => {
  for (const [text, expected] of [
    ["Meine PLZ ist 50667, aber bitte noch nichts ändern.", "defer"],
    ["Bitte noch warten.", "defer"],
    ["Warten Sie bitte noch kurz", "defer"],
    ["Bitte noch nicht ändern", "defer"],
    ["Das machen wir erst später", "defer"],
    ["Jetzt bitte noch nicht ändern.", "defer"],
    ["Nicht jetzt", "defer"],
    ["Okay, jetzt ändern.", "proceed"],
    ["Ja, bitte ändern", "proceed"],
    ["Jetzt können Sie es ausführen.", "proceed"],
    ["Bitte jetzt durchführen!", "proceed"],
    ["fortfahren", "proceed"],
    ["Meine PLZ ist 50667", null],
    ["Wie wird der Abschlag berechnet?", null],
    ["Okay", null],
    ["Ich möchte die Änderung doch nicht.", null],
    ["Ich möchte nichts ändern", null],
  ] as const) {
    it(`"${text}" → ${expected}`, () => {
      assert.equal(executionCue(text), expected);
    });
  }
});
