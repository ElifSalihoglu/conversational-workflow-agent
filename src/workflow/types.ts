import type { AccountStatus, ChatResponse, WorkflowSlot } from "../contract/chatApi";
import type { ChangeAbschlagWorkflow } from "../conversation/state";
import type { ConversationMessage } from "../conversation/history";
import type { ConversationGenerator } from "../llm/conversation";
import type { LlmCallContext } from "../llm/reliability";
import type { RouteDecision } from "../llm/router";
import type { WorkflowInterpreter } from "../llm/workflowInterpreter";
import type { EventLogger, LogFields } from "../observability/logger";

/*
 * Contracts shared by all workflows. Types only, plus the idle state constant.
 *
 * Layering: this file is the only place in `src/workflow/` that names a
 * concrete workflow state, and only as a type (see WorkflowStates). The
 * concrete state types import the base types from here, so the two files
 * reference each other through type-only imports, which are erased at runtime.
 *
 * Authentication is NOT part of the generic contract. A workflow that needs it
 * builds on AuthenticatedBase; one that does not builds on WorkflowBase.
 */

/**
 * Every workflow state, keyed by its `type` literal. Adding a workflow means
 * adding one line here; ConversationState, AnyWorkflow and the checks below
 * follow from it.
 */
export interface WorkflowStates {
  CHANGE_ABSCHLAG: ChangeAbschlagWorkflow;
}

export type WorkflowType = keyof WorkflowStates & string;

/** Fields every workflow instance has, whatever it collects. */
export type WorkflowBase<T extends string = WorkflowType> = {
  readonly type: T;
  /**
   * One logical mutation per workflow instance. Stored from the start so a
   * retried final turn reuses it and the mutation is applied at most once.
   */
  readonly operationId: string;
  /**
   * The customer asked not to execute yet ("bitte noch nichts ändern").
   * Collection (and authentication, where the workflow has it) continue, but no
   * side effect runs until an explicit go-ahead ("jetzt ändern") clears it. Set
   * and cleared only by deterministic cue detection, never by model output.
   */
  readonly executionOnHold: boolean;
};

/**
 * Credentials are transient: they are held only until an authentication
 * attempt and are then replaced by the customer id (success) or cleared
 * (failure). The union makes "authenticated but still holding a PLZ"
 * unrepresentable.
 */
export type CredentialState =
  | {
      readonly status: "collecting";
      readonly kundennummer: string | null;
      readonly plz: string | null;
    }
  | { readonly status: "authenticated"; readonly customerId: string };

/** Base of workflows that act on a customer's account and therefore authenticate first. */
export type AuthenticatedBase<T extends string = WorkflowType> = WorkflowBase<T> & {
  readonly credentials: CredentialState;
  readonly failedAuthAttempts: number;
};

/** Compile-time check that every entry of WorkflowStates is a WorkflowBase with a matching `type`. */
export type ValidWorkflowStates<M extends { readonly [K in keyof M]: WorkflowBase<K & string> }> = M;
export type CheckedWorkflowStates = ValidWorkflowStates<WorkflowStates>;

export type WorkflowStateOf<T extends WorkflowType> = WorkflowStates[T];

/** The state of whichever workflow is active. */
export type AnyWorkflow = WorkflowStates[WorkflowType];

/** The active workflows that authenticate; they, and only they, hold credentials. */
export type AnyAuthenticatedWorkflow = Extract<AnyWorkflow, AuthenticatedBase<string>>;

export type ConversationState =
  | { readonly status: "idle" }
  | { readonly status: "active"; readonly workflow: AnyWorkflow };

/** No workflow active. One shared instance, so callers can compare by identity. */
export const IDLE: ConversationState = { status: "idle" };

/** Result of one chat turn: the reply and the next state. Saving both is the caller's job. */
export type ChatTurn = {
  readonly response: ChatResponse;
  readonly state: ConversationState;
  /** Set only when this turn changes the verification status shown to the client. */
  readonly account?: AccountStatus;
  /** Set only when a generated general answer was shown: the generator's updated context. */
  readonly chatContext?: readonly ConversationMessage[];
};

/** What every workflow turn may use, independent of the workflow's own services. */
export type WorkflowRuntime = {
  /** Optional context-aware LLM interpreter for messages the parser cannot resolve. */
  readonly interpret?: WorkflowInterpreter;
  readonly log: EventLogger;
  /** Logger and turn deadline handed to LLM calls, so one turn has one shared time budget. */
  readonly llm?: LlmCallContext;
  /** General conversation generator; without it a general question gets the fixed fallback. */
  readonly converse?: ConversationGenerator;
  /** The generator's own short context (general turns only, redacted). */
  readonly chatContext?: readonly ConversationMessage[];
};

/** Runtime plus the workflow's own side-effect services (`{}` for none). */
export type WorkflowDeps<Services extends object = object> = WorkflowRuntime & Services;

/** Why the deterministic parser's result is not enough on its own. */
export type InterpretationReason = "ambiguous" | "guessed_slot" | "no_values" | "not_slot_shaped";

/**
 * Value type of an interpreter field in the strict output schema. Every field
 * is nullable on the wire (strict structured outputs require all fields).
 */
export type InterpreterFieldKind = "string" | "number";

/**
 * What one workflow contributes to the interpreter call: its prompt section and
 * the slot values the model may propose. Declarative on purpose, so this layer
 * needs no schema library; the interpreter builds its strict schema from it.
 * Proposed values are untrusted candidates, verified and validated by the
 * workflow like any other.
 */
export type InterpreterSpec<Candidates> = {
  /** Workflow-specific part of the prompt, appended to the shared interpreter rules. */
  readonly instructions: string;
  /** Slot value fields the model may fill, by name. */
  readonly fields: Readonly<Record<string, InterpreterFieldKind>>;
  /** Raw nullable model values to candidates; keeps only fields of this workflow and drops nulls. */
  readonly toCandidates: (raw: Readonly<Record<string, string | number | null>>) => Candidates;
};

/**
 * The only view of a workflow the model receives: slot names and flags,
 * non-sensitive facts, and the digit-masked history. Credential values never
 * belong here. A workflow may add further non-sensitive fields; they are
 * serialized as they are.
 */
export type InterpreterContextBase<T extends string = WorkflowType> = {
  readonly workflow: T;
  /** The slot being asked for; null when everything is collected and execution is on hold. */
  readonly awaiting: WorkflowSlot | null;
  readonly executionOnHold: boolean;
  /** Bounded, digit-masked recent messages. Untrusted context only. */
  readonly recentConversation: readonly ConversationMessage[];
};

/** Input for creating a workflow after the entry router proposed it. */
export type WorkflowStart = {
  readonly operationId: string;
  readonly message: string;
  /** Untrusted numeric value the router proposed, or null. Verified before use. */
  readonly routerHint: number | null;
};

/**
 * One turn's input to `advance`: what the parser and the interpreter produced,
 * and the flags that keep an unresolved turn from authenticating or executing.
 */
export type WorkflowTurn<Candidates, Parsed> = {
  readonly message: string;
  readonly parsed: Parsed;
  /** Values proposed by the interpreter; null when it was not consulted. */
  readonly interpreted: Candidates | null;
  readonly routerHint: number | null;
  /** This message put the workflow on hold (acknowledged while values are still missing). */
  readonly deferredNow: boolean;
  /** The interpreter was needed but failed: this turn must not authenticate or execute. */
  readonly interpretationUnavailable: boolean;
  /** The message was ambiguous and nothing resolved it: this turn must not authenticate or execute. */
  readonly ambiguityUnresolved: boolean;
};

/**
 * What a workflow provides to the (future) engine. The engine owns the
 * conversation protocol (cancel, hold and resume cues, interpretation and its
 * degradation, interruptions); the workflow owns its slots, validation,
 * execution and reply text. No member requires authentication.
 */
export interface WorkflowDefinition<
  W extends WorkflowBase<string>,
  Candidates = unknown,
  Parsed = unknown,
  Services extends object = object,
> {
  readonly type: W["type"];
  /** How the entry router recognises this workflow. */
  readonly routing: { readonly intent: string; readonly description: string };
  /** Workflow-specific interpreter prompt and fields; omitted while the interpreter uses its built-in prompt. */
  readonly interpreter?: InterpreterSpec<Candidates>;

  /** The untrusted numeric value the router proposed for this workflow; omitted if it proposes none. */
  routerHint?(decision: RouteDecision): number | null;
  create(input: WorkflowStart): W;
  /**
   * Deterministic extraction of slot values from one message. `phase` is "start" for the
   * message the router sent here (already interpreted by the router) and "continue" afterwards.
   */
  parse(workflow: W, message: string, phase: "start" | "continue"): Parsed;
  /** Why the parser result is not enough on its own; null when it is. */
  interpretationReason(parsed: Parsed, message: string): InterpretationReason | null;
  /** Explicit values (labelled, not merely guessed from the awaited slot) were found. */
  hasExplicitValues(parsed: Parsed): boolean;
  /** The parser kept at least one value after the workflow's own filtering. */
  hasCandidates(parsed: Parsed): boolean;
  /** The slot asked for next; null when everything is collected. */
  awaiting(workflow: W): WorkflowSlot | null;
  /** Merges values, authenticates if the workflow does, executes if allowed, and writes the reply. */
  advance(
    workflow: W,
    turn: WorkflowTurn<Candidates, Parsed>,
    deps: WorkflowDeps<Services>,
    isStart: boolean,
  ): Promise<ChatTurn>;
  /** What is still needed: the next slot as a question or reminder, or the on-hold notice. */
  pending(workflow: W, prefix: string, style: "ask" | "resume"): ChatResponse;
  contextFor(workflow: W, history: readonly ConversationMessage[]): InterpreterContextBase<W["type"]>;
  /** Values held right now that must stay out of text sent to the general conversation model. */
  secrets(workflow: W): readonly string[];
  /** Non-sensitive fields for logs: slot names and flags, never values. */
  logFields(workflow: W): LogFields;
}
