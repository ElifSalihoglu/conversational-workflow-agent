import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startChangeAbschlag } from "../app/abschlagWorkflow";
import { createInMemoryAbschlagService } from "../app/abschlagService";
import type { ChangeAbschlagWorkflow } from "../conversation/state";
import type { ConversationMessage } from "../conversation/history";
import type { WorkflowContext } from "../llm/workflowInterpreter";
import { noopLogger } from "../observability/logger";
import type {
  AnyAuthenticatedWorkflow,
  AnyWorkflow,
  AuthenticatedBase,
  ChatTurn,
  CheckedWorkflowStates,
  ConversationState,
  InterpreterContextBase,
  WorkflowBase,
  WorkflowDefinition,
  WorkflowStateOf,
  WorkflowStates,
  WorkflowType,
} from "./types";

// Compile-time assertions: a violation fails `npm run typecheck`, not only this file's run.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

type _TypeNames = Expect<Equal<WorkflowType, "CHANGE_ABSCHLAG">>;
type _StateMapping = Expect<Equal<WorkflowStateOf<"CHANGE_ABSCHLAG">, ChangeAbschlagWorkflow>>;
type _AnyWorkflow = Expect<Equal<AnyWorkflow, ChangeAbschlagWorkflow>>;
type _Checked = Expect<Equal<CheckedWorkflowStates, WorkflowStates>>;
type _AbschlagIsBase = Expect<ChangeAbschlagWorkflow extends WorkflowBase<"CHANGE_ABSCHLAG"> ? true : false>;
type _AbschlagIsAuthenticated = Expect<
  ChangeAbschlagWorkflow extends AuthenticatedBase<"CHANGE_ABSCHLAG"> ? true : false
>;
type _AuthenticatedSubset = Expect<Equal<AnyAuthenticatedWorkflow, ChangeAbschlagWorkflow>>;
// The existing interpreter context already satisfies the generic one.
type _InterpreterContext = Expect<
  WorkflowContext extends InterpreterContextBase<"CHANGE_ABSCHLAG"> ? true : false
>;
// The base contract has no credentials: authentication is optional.
type _BaseHasNoCredentials = Expect<"credentials" extends keyof WorkflowBase ? false : true>;

// A workflow without authentication, implemented only against the generic contracts.
type NoteWorkflow = WorkflowBase<"NOTE"> & { readonly text: string | null };
type NoteCandidates = { text?: string };
type NoteParsed = { found: string | null };

const noteDefinition: WorkflowDefinition<NoteWorkflow, NoteCandidates, NoteParsed> = {
  type: "NOTE",
  routing: { intent: "NOTE", description: "Customer wants to leave a note." },
  interpreter: {
    instructions: "The customer is leaving a note.",
    fields: { text: "string" },
    toCandidates: (raw) => (typeof raw.text === "string" ? { text: raw.text } : {}),
  },
  create: ({ operationId }) => ({ type: "NOTE", operationId, executionOnHold: false, text: null }),
  parse: (_workflow, message, _phase) => ({ found: message.trim() || null }),
  interpretationReason: (parsed) => (parsed.found === null ? "no_values" : null),
  hasExplicitValues: (parsed) => parsed.found !== null,
  hasCandidates: (parsed) => parsed.found !== null,
  awaiting: () => null,
  advance: async (_workflow, turn) =>
    ({
      response: { type: "fallback", reply: turn.parsed.found ?? "" },
      state: { status: "idle" },
    }) satisfies ChatTurn,
  pending: () => ({ type: "workflow_prompt", reply: "Text?", awaiting: "amount" }),
  contextFor: (workflow, history: readonly ConversationMessage[]) => ({
    workflow: workflow.type,
    awaiting: null,
    executionOnHold: workflow.executionOnHold,
    recentConversation: history,
  }),
  secrets: () => [],
  logFields: (workflow) => ({ workflowType: workflow.type, operationId: workflow.operationId }),
};

describe("workflow contracts", () => {
  it("lets a workflow without credentials implement the generic definition", async () => {
    const note = noteDefinition.create({ operationId: "op-1", message: "hi", routerHint: null });
    assert.deepEqual(Object.keys(note).sort(), ["executionOnHold", "operationId", "text", "type"]);
    assert.deepEqual(noteDefinition.secrets(note), []);
    assert.deepEqual(noteDefinition.logFields(note), { workflowType: "NOTE", operationId: "op-1" });
    assert.equal(noteDefinition.interpretationReason(noteDefinition.parse(note, "  ", "continue"), "  "), "no_values");
    const turn = await noteDefinition.advance(
      note,
      {
        message: "x",
        parsed: { found: "x" },
        interpreted: null,
        routerHint: null,
        deferredNow: false,
        interpretationUnavailable: false,
        ambiguityUnresolved: false,
      },
      { log: noopLogger },
      true,
    );
    assert.equal(turn.state.status, "idle");
  });

  it("builds workflow-specific interpreter candidates from raw model values", () => {
    const { toCandidates, fields } = noteDefinition.interpreter ?? assert.fail("missing interpreter spec");
    assert.deepEqual(fields, { text: "string" });
    assert.deepEqual(toCandidates({ text: "Hallo", other: 5 }), { text: "Hallo" });
    assert.deepEqual(toCandidates({ text: null }), {});
  });

  it("keeps the runtime shape of the Abschlag state unchanged", async () => {
    const turn = await startChangeAbschlag(
      null,
      "Ich möchte meinen Abschlag ändern",
      "op-shape",
      { abschlag: createInMemoryAbschlagService(), log: noopLogger },
    );
    assert.equal(turn.state.status, "active");
    if (turn.state.status !== "active") return;
    const state: ConversationState = turn.state;
    assert.equal(state.status, "active");
    assert.deepEqual(Object.keys(turn.state.workflow).sort(), [
      "credentials",
      "executionOnHold",
      "failedAuthAttempts",
      "operationId",
      "requestedAmount",
      "type",
    ]);
    assert.deepEqual(turn.state.workflow, {
      type: "CHANGE_ABSCHLAG",
      requestedAmount: null,
      credentials: { status: "collecting", kundennummer: null, plz: null },
      failedAuthAttempts: 0,
      executionOnHold: false,
      operationId: "op-shape",
    });
  });
});
