/*
 * What the workflow does when the LLM fails. Driven through handleChatMessage
 * with fakes; history is threaded like the server does. No network.
 *
 * Rules under test:
 *  - an interpreter failure that can go away (or only concerns this message)
 *    degrades the turn: nothing the interpreter could have proposed is used;
 *  - credential, quota and configuration failures and unknown errors are not
 *    hidden: the turn fails;
 *  - unresolved input never authenticates or executes anything;
 *  - the parser's independent, validated values survive, ambiguous ones do not.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import OpenAI from "openai";
import { appendExchange, type ConversationMessage } from "../conversation/history";
import { IDLE, type ChangeAbschlagWorkflow, type ConversationState } from "../conversation/state";
import type { LlmCallContext, LlmErrorCategory } from "../llm/reliability";
import type { RouteDecision } from "../llm/router";
import { WorkflowInterpreterError, type WorkflowInterpretation, type WorkflowInterpreter } from "../llm/workflowInterpreter";
import type { LogFields } from "../observability/logger";
import { createInMemoryAbschlagService } from "./abschlagService";
import { handleChatMessage, type ChatTurn } from "./chat";
import { executionCue } from "./slots";
import { WORKFLOW_MESSAGES } from "./workflowMessages";

const START_90 = "Ich möchte meinen Abschlag auf 90 Euro ändern.";
const NOTICE = WORKFLOW_MESSAGES.interpretationUnavailable;
const changeTo = (requestedAmount: number | null): RouteDecision => ({ intent: "CHANGE_ABSCHLAG", requestedAmount });

const sdk = (status: number) => OpenAI.APIError.generate(status, { error: { message: "secret upstream detail" } }, undefined, new Headers());

/** An interpreter error as the real component raises it. */
const interpreterError = (category: LlmErrorCategory, cause?: unknown) =>
  new WorkflowInterpreterError("Interpretation request failed", { category, ...(cause === undefined ? {} : { cause }) });

const failsWith = (error: Error): WorkflowInterpreter => async () => {
  throw error;
};
const transient = failsWith(interpreterError("server", sdk(503)));

async function converse(
  messages: readonly string[],
  { interpret, route = async () => changeTo(90) }: { interpret?: WorkflowInterpreter; route?: (m: string, call?: LlmCallContext) => Promise<RouteDecision> } = {},
) {
  const abschlag = createInMemoryAbschlagService();
  const events: { event: string; fields: LogFields }[] = [];
  const record = (event: string, fields: LogFields = {}) => void events.push({ event, fields });
  const turns: ChatTurn[] = [];
  let state: ConversationState = IDLE;
  let history: readonly ConversationMessage[] = [];
  for (const message of messages) {
    const turn = await handleChatMessage(
      message,
      state,
      {
        route,
        abschlag,
        ...(interpret ? { interpret } : {}),
        newOperationId: () => "op-1",
        log: { info: record, error: record },
      },
      history,
    );
    turns.push(turn);
    history = appendExchange(history, message, turn.response.reply);
    state = turn.state;
  }
  const last = turns.at(-1);
  assert.ok(last);
  return { turns, last, abschlag, events };
}

const workflowOf = (state: ConversationState): ChangeAbschlagWorkflow => {
  assert.equal(state.status, "active");
  return state.status === "active" ? state.workflow : (undefined as never);
};

describe("interpreter failure: the turn degrades", () => {
  it("answers with a notice and the pending prompt, and leaves the workflow unchanged", async () => {
    const { turns, last, abschlag } = await converse([START_90, "Wie wird der Abschlag berechnet?"], { interpret: transient });
    assert.deepEqual(last.response, {
      type: "workflow_prompt",
      reply: `${NOTICE} ${WORKFLOW_MESSAGES.ask.kundennummer}`,
      awaiting: "kundennummer",
    });
    assert.deepEqual(last.state, turns[0]?.state, "stored state is exactly as before");
    assert.equal(last.account, undefined);
    assert.deepEqual(abschlag.appliedEffects, []);
  });

  it("logs a category-only event without the message text", async () => {
    const { events } = await converse([START_90, "Wie wird der Abschlag berechnet?"], { interpret: transient });
    const event = events.find((e) => e.event === "workflow.interpretation_unavailable");
    assert.ok(event);
    assert.equal(event.fields.category, "server");
    assert.equal(event.fields.reason, "no_values");
    assert.equal(event.fields.operationId, "op-1");
    const text = JSON.stringify(events);
    assert.ok(!text.includes("berechnet") && !text.includes("secret upstream detail"));
    assert.ok(!events.some((e) => e.event === "workflow.interpretation"), "a failed call is not logged as an interpretation");
  });

  it("degrades for every category that can go away or concerns only this message", async () => {
    const degradable: [string, Error][] = [
      ["rate_limit", interpreterError("rate_limit", sdk(429))],
      ["timeout", interpreterError("timeout", new OpenAI.APIConnectionTimeoutError())],
      ["network", interpreterError("network", new OpenAI.APIConnectionError({ message: "reset" }))],
      ["server", interpreterError("server", sdk(500))],
      ["refusal", interpreterError("refusal")],
      ["incomplete", interpreterError("incomplete")],
      ["invalid_output", interpreterError("invalid_output")],
      ["category derived from the cause", new WorkflowInterpreterError("Interpretation request failed", { cause: sdk(503) })],
    ];
    for (const [name, error] of degradable) {
      const { last } = await converse([START_90, "Wie wird der Abschlag berechnet?"], { interpret: failsWith(error) });
      assert.equal(last.response.reply, `${NOTICE} ${WORKFLOW_MESSAGES.ask.kundennummer}`, name);
    }
  });

  it("does not hide credential, quota and configuration failures or unknown errors", async () => {
    const fatal: [string, Error][] = [
      ["authentication", interpreterError("authentication", sdk(401))],
      ["configuration", interpreterError("configuration", sdk(404))],
      ["quota", interpreterError("quota", sdk(429))],
      ["unknown category", interpreterError("unknown")],
      ["plain error", new Error("boom")],
      ["error without category or cause", new WorkflowInterpreterError("Interpretation request failed")],
    ];
    for (const [name, error] of fatal) {
      await assert.rejects(converse([START_90, "Wie wird der Abschlag berechnet?"], { interpret: failsWith(error) }), (e: unknown) => e === error, name);
    }
  });

  it("starts a workflow from an ambiguous first message with the notice and no amount", async () => {
    const { last } = await converse(["Ich möchte meinen Abschlag ändern, 90 oder 95"], {
      interpret: transient,
      route: async () => changeTo(null),
    });
    assert.equal(last.response.reply, `${WORKFLOW_MESSAGES.started} ${NOTICE} ${WORKFLOW_MESSAGES.ask.amount}`);
    const workflow = workflowOf(last.state);
    assert.equal(workflow.requestedAmount, null);
    assert.equal(workflow.operationId, "op-1");
  });
});

describe("interpreter failure: no value from unresolved input is applied", () => {
  it("drops the parser's guess for a number inside a sentence", async () => {
    const { last } = await converse([START_90, "Meine Nummer ist doch 48213"], { interpret: transient });
    assert.deepEqual(workflowOf(last.state).credentials, { status: "collecting", kundennummer: null, plz: null });
    assert.equal(last.response.reply, `${NOTICE} ${WORKFLOW_MESSAGES.ask.kundennummer}`);
  });

  it("discards ambiguous candidates", async () => {
    const { turns, last } = await converse([START_90, "48213 oder 50667"], { interpret: transient });
    assert.deepEqual(last.state, turns[0]?.state);
  });

  it("keeps a labelled value the parser validated on its own, and still asks for the rest", async () => {
    const { last } = await converse([START_90, "Kundennummer 48213 und noch 7 oder 8"], { interpret: transient });
    const workflow = workflowOf(last.state);
    assert.deepEqual(workflow.credentials, { status: "collecting", kundennummer: "48213", plz: null });
    assert.equal(workflow.requestedAmount, 90);
    assert.equal(last.response.reply, `${NOTICE} ${WORKFLOW_MESSAGES.ask.plz}`);
  });

  it("never authenticates or executes on an unresolved message", async () => {
    const { last, abschlag } = await converse([START_90, "48213", "ich wohne in 50667"], { interpret: transient });
    assert.deepEqual(workflowOf(last.state).credentials, { status: "collecting", kundennummer: "48213", plz: null });
    assert.equal(last.account, undefined);
    assert.deepEqual(abschlag.appliedEffects, []);
    assert.equal(await abschlag.getScheduledAbschlag("48213"), null);
  });

  it("control: the same message completes the change when the interpreter works", async () => {
    const works: WorkflowInterpreter = async (): Promise<WorkflowInterpretation> => ({ kind: "SLOT_VALUES", values: { plz: "50667" } });
    const { last, abschlag } = await converse([START_90, "48213", "ich wohne in 50667"], { interpret: works });
    assert.equal(last.response.type, "abschlag_changed");
    assert.equal(abschlag.appliedEffects.length, 1);
  });

  it("a retry after the failure completes the change with a single effect", async () => {
    let calls = 0;
    const flaky: WorkflowInterpreter = async () => {
      calls += 1;
      if (calls === 1) throw interpreterError("timeout", new OpenAI.APIConnectionTimeoutError());
      return { kind: "SLOT_VALUES", values: { plz: "50667" } };
    };
    const { turns, last, abschlag } = await converse([START_90, "48213", "ich wohne in 50667", "ich wohne in 50667"], { interpret: flaky });
    assert.equal(turns[2]?.response.reply, `${NOTICE} ${WORKFLOW_MESSAGES.ask.plz}`);
    assert.equal(last.response.type, "abschlag_changed");
    assert.deepEqual(abschlag.appliedEffects.map((e) => e.operationId), ["op-1"]);
  });
});

describe("deterministic processing does not depend on the LLM", () => {
  const mustNotBeCalled: WorkflowInterpreter = async () => {
    throw new Error("the interpreter must not be called");
  };

  it("completes a change from plain values with an unusable interpreter", async () => {
    const { last, abschlag } = await converse([START_90, "48213", "50667"], { interpret: mustNotBeCalled });
    assert.equal(last.response.type, "abschlag_changed");
    assert.equal(abschlag.appliedEffects.length, 1);
  });

  it("cancels and holds deterministically", async () => {
    const cancelled = await converse([START_90, "abbrechen"], { interpret: mustNotBeCalled });
    assert.equal(cancelled.last.response.type, "workflow_cancelled");
    const held = await converse([START_90, "48213", "Bitte noch warten", "50667"], { interpret: mustNotBeCalled });
    assert.equal(held.last.response.type, "workflow_on_hold");
    assert.deepEqual(held.abschlag.appliedEffects, []);
  });
});

describe("one time budget per turn", () => {
  it("gives the router and the interpreter the same logger and deadline", async () => {
    const seen: (LlmCallContext | undefined)[] = [];
    const interpret: WorkflowInterpreter = async (_message, _context, call) => {
      seen.push(call);
      return { kind: "UNCLEAR" };
    };
    await converse(["Ich möchte meinen Abschlag ändern, 90 oder 95"], {
      interpret,
      route: async (_message, call) => {
        seen.push(call);
        return changeTo(null);
      },
    });
    assert.equal(seen.length, 2);
    const [routerCall, interpreterCall] = seen;
    assert.equal(typeof routerCall?.deadline, "number");
    assert.equal(routerCall?.deadline, interpreterCall?.deadline);
    assert.equal(routerCall?.log, interpreterCall?.log);
  });

  it("uses a new deadline for each turn", async () => {
    const deadlines: number[] = [];
    const route = async (_message: string, call?: LlmCallContext): Promise<RouteDecision> => {
      deadlines.push(call?.deadline ?? -1);
      return { intent: "UNSUPPORTED" };
    };
    await converse(["Wie ist das Wetter?"], { route });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await converse(["Und morgen?"], { route });
    assert.equal(deadlines.length, 2);
    assert.ok(deadlines[1]! > deadlines[0]!);
  });
});

describe("interpreter failure: unresolved input cannot authenticate or execute", () => {
  const ON_HOLD_90 = `${NOTICE} ${WORKFLOW_MESSAGES.onHold(90)}`;

  it("a message that might have been a cancellation does not execute the change", async () => {
    // Authenticated, amount still missing; the labelled amount in this message might be part of "no".
    const messages = ["Ich möchte meinen Abschlag ändern.", "Kundennummer 48213 PLZ 50667", "Doch nicht auf 90 Euro, 7 oder 8"];
    const route = async () => changeTo(null);
    const degraded = await converse(messages, { interpret: transient, route });
    assert.deepEqual(degraded.abschlag.appliedEffects, [], "nothing executed");
    assert.equal(degraded.last.response.type, "workflow_on_hold");
    assert.equal(degraded.last.response.reply, ON_HOLD_90);
    const workflow = workflowOf(degraded.last.state);
    assert.equal(workflow.requestedAmount, 90, "the parser's labelled value is kept");
    assert.equal(workflow.executionOnHold, true, "but nothing runs until an explicit go-ahead");

    // With the interpreter available the same message is a cancellation.
    const cancelling: WorkflowInterpreter = async () => ({ kind: "CANCEL" });
    const control = await converse(messages, { interpret: cancelling, route });
    assert.equal(control.last.response.type, "workflow_cancelled");
    assert.deepEqual(control.abschlag.appliedEffects, []);

    // Only the explicit go-ahead executes, with the kept amount.
    const proceeded = await converse([...messages, "jetzt ändern"], { interpret: transient, route });
    assert.equal(proceeded.last.response.type, "abschlag_changed");
    assert.deepEqual(proceeded.abschlag.appliedEffects.map((e) => e.operationId), ["op-1"]);
  });

  it("completing the credentials in an unresolved message does not authenticate or execute", async () => {
    const { last, abschlag, events } = await converse([START_90, "48213", "PLZ 50667 und 3 oder 4"], { interpret: transient });
    assert.equal(last.response.reply, ON_HOLD_90);
    assert.equal(last.account, undefined, "no account status was revealed");
    assert.deepEqual(workflowOf(last.state).credentials, { status: "collecting", kundennummer: "48213", plz: "50667" });
    assert.equal(workflowOf(last.state).failedAuthAttempts, 0);
    assert.equal(workflowOf(last.state).executionOnHold, true);
    assert.deepEqual(abschlag.appliedEffects, []);
    assert.ok(!events.some((e) => e.event === "authentication.result"), "no authentication attempt was made");

    const done = await converse([START_90, "48213", "PLZ 50667 und 3 oder 4", "jetzt ändern"], { interpret: transient });
    assert.equal(done.last.response.type, "abschlag_changed");
    assert.equal(done.last.account?.verified, true);
    assert.equal(done.abschlag.appliedEffects.length, 1);
  });

  it("a go-ahead mixed with an unresolved correction does not execute", async () => {
    const setup = [START_90, "Bitte noch warten", "48213", "50667"];
    assert.equal(executionCue("jetzt ausführen, aber 95 oder 100"), "proceed", "the message does contain a go-ahead");
    const mixed = await converse([...setup, "jetzt ausführen, aber 95 oder 100"], { interpret: transient });
    assert.deepEqual(mixed.abschlag.appliedEffects, [], "the user may have wanted a different amount");
    assert.equal(mixed.last.response.reply, ON_HOLD_90);
    assert.equal(workflowOf(mixed.last.state).requestedAmount, 90);
    assert.equal(workflowOf(mixed.last.state).executionOnHold, true);
    // The plain go-ahead then executes.
    const plain = await converse([...setup, "jetzt ausführen, aber 95 oder 100", "jetzt ändern"], { interpret: transient });
    assert.equal(plain.last.response.type, "abschlag_changed");
    assert.equal(plain.abschlag.appliedEffects.length, 1);
  });

  it("a first message with complete but unresolved information starts the workflow on hold", async () => {
    const { last, abschlag } = await converse(
      ["Ändere auf 90 Euro. Kundennummer 48213, PLZ 50667, oder 50668"],
      { interpret: transient },
    );
    assert.equal(last.response.reply, `${WORKFLOW_MESSAGES.started} ${ON_HOLD_90}`);
    assert.equal(workflowOf(last.state).executionOnHold, true);
    assert.deepEqual(abschlag.appliedEffects, []);
    assert.deepEqual(last.account, { verified: false });
  });

  it("does not change turns that needed no interpretation", async () => {
    const { last, abschlag } = await converse([START_90, "Kundennummer 48213 PLZ 50667"], { interpret: transient });
    assert.equal(last.response.type, "abschlag_changed");
    assert.equal(abschlag.appliedEffects.length, 1);
  });
});
