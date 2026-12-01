/*
 * Compile-time checks of the workflow contracts. This file has no runtime tests: a violation fails
 * `npm run typecheck`. Runtime behavior of the state shapes is covered by the workflow tests.
 */
import type { AbschlagContext } from "../app/abschlagWorkflow";
import type { ChangeAbschlagWorkflow, ScheduleCallbackWorkflow } from "../conversation/state";
import type { ConversationMessage } from "../conversation/history";
import type {
  AnyAuthenticatedWorkflow,
  AnyWorkflow,
  AuthenticatedBase,
  ChatTurn,
  CheckedWorkflowStates,
  InterpreterContextBase,
  WorkflowBase,
  WorkflowDefinition,
  WorkflowStateOf,
  WorkflowStates,
  WorkflowType,
} from "./types";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

type _TypeNames = Expect<Equal<WorkflowType, "CHANGE_ABSCHLAG" | "SCHEDULE_CALLBACK">>;
type _StateMapping = Expect<Equal<WorkflowStateOf<"CHANGE_ABSCHLAG">, ChangeAbschlagWorkflow>>;
type _AnyWorkflow = Expect<Equal<AnyWorkflow, ChangeAbschlagWorkflow | ScheduleCallbackWorkflow>>;
type _Checked = Expect<Equal<CheckedWorkflowStates, WorkflowStates>>;
type _AbschlagIsBase = Expect<ChangeAbschlagWorkflow extends WorkflowBase<"CHANGE_ABSCHLAG"> ? true : false>;
type _AbschlagIsAuthenticated = Expect<
  ChangeAbschlagWorkflow extends AuthenticatedBase<"CHANGE_ABSCHLAG"> ? true : false
>;
// Both workflows authenticate here; one that does not would be missing from this union.
type _AuthenticatedSubset = Expect<Equal<AnyAuthenticatedWorkflow, ChangeAbschlagWorkflow | ScheduleCallbackWorkflow>>;
// The Abschlag interpreter context extends the generic one.
type _InterpreterContext = Expect<AbschlagContext extends InterpreterContextBase<"CHANGE_ABSCHLAG"> ? true : false>;
// The base contract has no credentials: authentication is optional.
type _BaseHasNoCredentials = Expect<"credentials" extends keyof WorkflowBase ? false : true>;

// A workflow without authentication, implemented only against the generic contracts.
type NoteWorkflow = WorkflowBase<"NOTE"> & { readonly text: string | null };
type NoteParsed = { found: string | null };

const noteDefinition: WorkflowDefinition<NoteWorkflow, NoteParsed> = {
  type: "NOTE",
  routing: { intent: "NOTE", description: "Customer wants to leave a note." },
  replies: { cancelled: "Abgebrochen.", resumed: "Weiter.", mixedIntent: "Bitte getrennt." },
  interpreter: {
    situation: "The customer is leaving a note.",
    slotValues: ["- SLOT_VALUES: the message states the note text."],
    cancel: "the customer no longer wants to leave a note.",
    fieldNotes: ["- text: the note exactly as written."],
    fields: { text: { kind: "string" } },
    toCandidates: (raw) => ({ text: raw.text }),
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
