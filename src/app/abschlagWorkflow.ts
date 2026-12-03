import type { AccountStatus, ChatResponse } from "../contract/chatApi";
import type { ConversationMessage } from "../conversation/history";
import {
  IDLE,
  knownCredentialValues,
  missingSlots,
  type AbschlagSlot,
  type ChangeAbschlagWorkflow,
  type ConversationState,
} from "../conversation/state";
import { isSameAbschlagAmount } from "../domain/abschlag";
import type { Customer } from "../domain/customer";
import type { EventLogger } from "../observability/logger";
import { authenticateStep, initialCredentials, MAX_AUTH_ATTEMPTS } from "../workflow/credentials";
import { executionCue } from "../workflow/cues";
import { continueWorkflow, remindWorkflow, startWorkflow } from "../workflow/engine";
import type {
  CandidateValues,
  ChatTurn,
  InterpretationReason,
  InterpreterContextBase,
  WorkflowDefinition,
  WorkflowDeps,
} from "../workflow/types";
import { executeAuthenticatedAbschlagChange } from "./abschlagChange";
import { abschlagInterpreterSpec } from "./abschlagInterpreter";
import type { AbschlagService } from "./abschlagService";
import { collectCandidates, mergeCandidates, reclassifyCredential, type TurnInput } from "./slotCollection";
import {
  amountHasChangeEvidence,
  extractSlots,
  isUnambiguousSlotInput,
  rejectedAmounts,
  rejectsAmount,
  type SlotCandidates,
  type SlotExtraction,
} from "./slots";
import { WORKFLOW_MESSAGES } from "./workflowMessages";

/*
 * The CHANGE_ABSCHLAG workflow: a WorkflowDefinition for the generic engine
 * (workflow/engine.ts), which owns the conversation protocol (cancel, hold and
 * resume cues, interruptions, interpreter degradation).
 *
 * This file keeps what is specific to the Abschlag: parsing amounts, merging
 * slots, authenticating once both credentials are present, the ±30% rule and
 * exactly one side effect through AbschlagService, and the replies. The LLM
 * only proposes an interpretation; every decision and state transition is
 * made in code.
 */

export { MAX_AUTH_ATTEMPTS };
export type { ChatTurn };

export type AbschlagServices = { readonly abschlag: AbschlagService };

/** The shared workflow runtime plus the Abschlag side-effect service. */
export type WorkflowDependencies = WorkflowDeps<AbschlagServices>;

/** `raw` is what the parser found; `extraction` is `raw` after dropping an amount the message does not tie to the change. */
type AbschlagParsed = { readonly raw: SlotExtraction; readonly extraction: SlotExtraction };

const UNVERIFIED: AccountStatus = { verified: false };

function active(workflow: ChangeAbschlagWorkflow): ConversationState {
  return { status: "active", workflow };
}

const verifiedAccount = (
  customer:
    Customer | { readonly customerId: string; readonly currentAmount: number },
): AccountStatus =>
  "kundennummer" in customer
    ? {
        verified: true,
        kundennummer: customer.kundennummer,
        abschlag: customer.abschlag,
      }
    : {
        verified: true,
        kundennummer: customer.customerId,
        abschlag: customer.currentAmount,
      };

/**
 * The slot the workflow asks for next, or null when everything is collected.
 * An active workflow misses at least one slot unless execution is on hold.
 */
const nextSlot = (workflow: ChangeAbschlagWorkflow): AbschlagSlot | null =>
  missingSlots(workflow)[0] ?? null;

/**
 * What the workflow still needs: the next slot (as a question, or as a
 * reminder after a side question), or the on-hold notice when complete.
 */
function pendingResponse(
  workflow: ChangeAbschlagWorkflow,
  prefix: string,
  style: "ask" | "resume",
): Extract<ChatResponse, { type: "workflow_prompt" | "workflow_on_hold" }> {
  // missingSlots lists "amount" while it is null, so "nothing missing" implies a known amount.
  const slot = nextSlot(workflow) ?? "amount";
  if (workflow.requestedAmount !== null && nextSlot(workflow) === null) {
    return {
      type: "workflow_on_hold",
      reply: `${prefix}${WORKFLOW_MESSAGES.onHold(workflow.requestedAmount)}`,
    };
  }
  return {
    type: "workflow_prompt",
    reply: `${prefix}${WORKFLOW_MESSAGES[style][slot]}`,
    awaiting: slot,
  };
}


export const abschlagWorkflow: WorkflowDefinition<
  ChangeAbschlagWorkflow,
  AbschlagParsed,
  AbschlagServices
> = {
  type: "CHANGE_ABSCHLAG",
  routing: {
    intent: "CHANGE_ABSCHLAG",
    description: "The customer wants to change (set, raise, lower) their monthly Abschlag.",
  },
  replies: {
    cancelled: WORKFLOW_MESSAGES.cancelled,
    resumed: WORKFLOW_MESSAGES.resumed,
    mixedIntent: WORKFLOW_MESSAGES.mixedIntent,
  },
  interpreter: abschlagInterpreterSpec,
  routerHint: (decision) => (decision.intent === "CHANGE_ABSCHLAG" ? decision.requestedAmount : null),
  create: ({ operationId, message }) => ({
    type: "CHANGE_ABSCHLAG",
    requestedAmount: null,
    credentials: initialCredentials(),
    failedAuthAttempts: 0,
    // "…auf 90 Euro ändern, aber noch nicht ausführen" defers from the first message on.
    executionOnHold: executionCue(message) === "defer",
    operationId,
  }),
  parse(workflow, message, phase) {
    if (phase === "start") {
      const raw = extractSlots(message, nextSlot(workflow));
      // "Nicht 90 Euro": a rejected amount is never taken from the first message.
      const extraction: SlotExtraction =
        raw.candidates.amount !== undefined && rejectsAmount(message)
          ? { ...raw, candidates: withoutAmount(raw.candidates) }
          : raw;
      return { raw, extraction };
    }
    const raw = extractSlots(message, nextSlot(workflow), { amountKnown: workflow.requestedAmount !== null });
    // An amount the message does not tie to the change (another topic) is never taken from the parser,
    // and the interpreter's amount needs the same tie (see collectCandidates).
    const extraction: SlotExtraction =
      raw.candidates.amount !== undefined && (!amountHasChangeEvidence(message) || rejectsAmount(message))
        ? { ...raw, candidates: withoutAmount(raw.candidates) }
        : raw;
    return { raw, extraction };
  },
  interpretationReason: ({ raw }, message) => reasonFor(raw, message),
  hasExplicitValues: ({ raw }) =>
    raw.guessedSlot === null &&
    (Object.keys(raw.candidates).length > 0 || raw.relativeAmount || raw.reclassifiedAs !== null),
  hasCandidates: ({ extraction }) => Object.keys(extraction.candidates).length > 0,
  awaiting: nextSlot,
  async advance(workflow, turn, deps, isStart) {
    const current = isStart ? workflow : withoutRejectedAmount(workflow, turn.message, deps.log);
    const result = await processMessage(
      current,
      turn.message,
      {
        extraction: turn.parsed.extraction,
        interpreted: toSlotCandidates(turn.interpreted),
        proposedAmount: turn.routerHint,
        deferredNow: turn.deferredNow,
        interpretationUnavailable: turn.interpretationUnavailable,
        ambiguityUnresolved: turn.ambiguityUnresolved,
      },
      deps,
      isStart,
    );
    // A new workflow always starts unverified, unless this very turn authenticated.
    return isStart ? { ...result, account: result.account ?? UNVERIFIED } : result;
  },
  async recover({ operationId }, { abschlag, log }) {
    const done = await abschlag.findOperation(operationId);
    if (done === null) return null;
    log.info("workflow.recovered", { outcome: done.kind, operationId });
    const reply = (text: string) => `${WORKFLOW_MESSAGES.alreadyExecuted} ${text}`;
    return {
      response:
        done.kind === "change_scheduled"
          ? { type: "abschlag_changed", reply: reply(WORKFLOW_MESSAGES.changed(done.newAmount)), newAmount: done.newAmount }
          : { type: "employee_callback", reply: reply(WORKFLOW_MESSAGES.employeeCallback) },
      state: IDLE,
    };
  },
  pending: pendingResponse,
  contextFor: toWorkflowContext,
  secrets: knownCredentialValues,
  logFields: (workflow) => ({
    workflowType: workflow.type,
    missing: missingSlots(workflow).join(",") || null,
    authenticated: workflow.credentials.status === "authenticated",
    operationId: workflow.operationId,
  }),
};

// Entry points kept for callers and tests that predate the generic engine.

/** Starts a new workflow after the router proposed CHANGE_ABSCHLAG. */
export const startChangeAbschlag = (
  proposedAmount: number | null,
  message: string,
  operationId: string,
  deps: WorkflowDependencies,
  history: readonly ConversationMessage[] = [],
): Promise<ChatTurn> =>
  startWorkflow(abschlagWorkflow, { operationId, message, routerHint: proposedAmount }, deps, history);

/** Repeats the prompt for the next missing slot after a small-talk acknowledgement. */
export const remindChangeAbschlag = (workflow: ChangeAbschlagWorkflow, acknowledgement: string): ChatTurn =>
  remindWorkflow(abschlagWorkflow, workflow, acknowledgement);

/** Handles a message while the workflow is active. Never calls the entry router. */
export const continueChangeAbschlag = (
  current: ChangeAbschlagWorkflow,
  message: string,
  deps: WorkflowDependencies,
  history: readonly ConversationMessage[] = [],
): Promise<ChatTurn> => continueWorkflow(abschlagWorkflow, current, message, deps, history);

/** "Nicht auf 90 Euro" while 90 is collected: the amount is invalid until a new one is given. */
function withoutRejectedAmount(
  workflow: ChangeAbschlagWorkflow,
  message: string,
  log: EventLogger,
): ChangeAbschlagWorkflow {
  const { requestedAmount } = workflow;
  if (
    requestedAmount === null ||
    !rejectedAmounts(message).some((n) =>
      isSameAbschlagAmount(n, requestedAmount),
    )
  ) {
    return workflow;
  }
  log.info("workflow.amount_rejected", { operationId: workflow.operationId });
  return { ...workflow, requestedAmount: null };
}

/**
 * Why the parser's result is not enough on its own; null when it is. The parser
 * result is used alone only for unambiguous, state-appropriate input: a plain
 * value, a labelled credential, or an amount that is clearly about the change.
 */
function reasonFor(
  extraction: SlotExtraction,
  message: string,
): InterpretationReason | null {
  if (extraction.ambiguous) return "ambiguous";
  if (extraction.guessedSlot !== null) return "guessed_slot";
  const nothingFound =
    Object.keys(extraction.candidates).length === 0 &&
    !extraction.relativeAmount &&
    extraction.reclassifiedAs === null;
  if (nothingFound) return "no_values";
  return isUnambiguousSlotInput(message, extraction) ? null : "not_slot_shaped";
}

/** Narrows the interpreter's values to the Abschlag slots, keeping only values of the right type. */
function toSlotCandidates(values: CandidateValues | null): SlotCandidates | null {
  if (values === null) return null;
  const { amount, kundennummer, plz } = values;
  return {
    ...(typeof amount === "number" ? { amount } : {}),
    ...(typeof kundennummer === "string" ? { kundennummer } : {}),
    ...(typeof plz === "string" ? { plz } : {}),
  };
}

function withoutAmount(candidates: SlotCandidates): SlotCandidates {
  const { amount: _amount, ...rest } = candidates;
  return rest;
}

/** What the interpreter receives for this workflow, on top of the generic fields. */
export type AbschlagContext = InterpreterContextBase<"CHANGE_ABSCHLAG"> & {
  /** Not sensitive; lets the model recognise a correction of the amount. */
  readonly requestedAmount: number | null;
  readonly collected: readonly ("kundennummer" | "plz")[];
  readonly authenticated: boolean;
};

/**
 * The only view of the workflow the model receives: slot names and flags,
 * the (non-sensitive) requested amount, and the digit-masked history.
 * Credential values are never included.
 */
export function toWorkflowContext(
  workflow: ChangeAbschlagWorkflow,
  history: readonly ConversationMessage[],
): AbschlagContext {
  const { credentials } = workflow;
  const collected =
    credentials.status === "collecting"
      ? (["kundennummer", "plz"] as const).filter(
          (slot) => credentials[slot] !== null,
        )
      : [];
  return {
    workflow: workflow.type,
    awaiting: nextSlot(workflow),
    executionOnHold: workflow.executionOnHold,
    requestedAmount: workflow.requestedAmount,
    collected,
    authenticated: credentials.status === "authenticated",
    recentConversation: history,
  };
}

async function processMessage(
  current: ChangeAbschlagWorkflow,
  message: string,
  input: TurnInput,
  deps: WorkflowDependencies,
  isStart: boolean,
): Promise<ChatTurn> {
  const { log } = deps;
  const { relativeAmount, reclassifiedAs } = input.extraction;
  const candidates = collectCandidates(current, message, input, log);
  if (relativeAmount) {
    log.info("workflow.slot_rejected", {
      slot: "amount",
      reason: "relative_amount",
    });
  }
  // A new, unsupported amount request replaces any earlier amount (fail closed).
  const base = reclassifyCredential(
    relativeAmount ? { ...current, requestedAmount: null } : current,
    reclassifiedAs,
    log,
  );
  const merged = mergeCandidates(base, candidates, log);
  let workflow = merged.workflow;
  const updatedAmount =
    current.requestedAmount !== null &&
    workflow.requestedAmount !== null &&
    !isSameAbschlagAmount(current.requestedAmount, workflow.requestedAmount)
      ? workflow.requestedAmount
      : null;
  if (updatedAmount !== null) {
    log.info("workflow.amount_updated", { operationId: workflow.operationId });
  }
  let account: AccountStatus | undefined;
  let justAuthenticated = false;

  // The interpreter was needed for this message but failed, so what the customer
  // meant is not fully known: a cancellation, a correction or a go-ahead may be
  // hiding in it. Values the parser validated on its own are kept, but nothing
  // is authenticated or executed on this turn. If everything needed is now
  // present, the workflow goes on hold, so only an explicit go-ahead
  // ("jetzt ändern") on a later turn executes it.
  const unresolved =
    input.interpretationUnavailable || input.ambiguityUnresolved;
  if (
    unresolved &&
    workflow.requestedAmount !== null &&
    nextSlot(workflow) === null &&
    !workflow.executionOnHold
  ) {
    workflow = { ...workflow, executionOnHold: true };
    log.info("workflow.execution_deferred", {
      operationId: workflow.operationId,
      reason: "interpretation_unavailable",
    });
  }

  // Authenticate as soon as both credentials are present; they are cleared either way.
  if (!unresolved) {
    const step = authenticateStep(workflow, workflow.operationId, log, deps.authThrottle);
    switch (step.kind) {
      case "skipped":
        break;
      case "locked":
        return {
          response: {
            type: "authentication_failed",
            reply: WORKFLOW_MESSAGES.authFailedLocked,
            canRetry: false,
          },
          state: IDLE,
          account: UNVERIFIED,
        };
      case "retry":
        // Same message whichever value was wrong; the amount is kept.
        return {
          response: {
            type: "authentication_failed",
            reply: WORKFLOW_MESSAGES.authFailedRetry,
            canRetry: true,
          },
          state: active({
            ...workflow,
            credentials: step.credentials,
            failedAuthAttempts: step.failedAuthAttempts,
          }),
          account: UNVERIFIED,
        };
      case "authenticated":
        workflow = { ...workflow, credentials: step.credentials };
        account = verifiedAccount(step.customer);
        justAuthenticated = true;
        break;
    }
  }

  // Complete information is not permission: a workflow on hold never executes.
  if (
    !unresolved &&
    workflow.credentials.status === "authenticated" &&
    workflow.requestedAmount !== null &&
    !workflow.executionOnHold
  ) {
    return decide(
      workflow.credentials.customerId,
      workflow.requestedAmount,
      workflow.operationId,
      deps,
    );
  }

  // Still collecting or on hold: explain a rejected value, otherwise ask for what is missing.
  const intro = justAuthenticated
    ? `${WORKFLOW_MESSAGES.authenticated} `
    : isStart
      ? `${WORKFLOW_MESSAGES.started} `
      : "";
  // A corrected amount is confirmed back, so a misunderstanding is visible before it is used.
  const amountNote =
    updatedAmount === null
      ? ""
      : `${WORKFLOW_MESSAGES.amountUpdated(updatedAmount)} `;
  // Acknowledge a fresh defer request while information is still missing.
  const deferNote =
    input.deferredNow && nextSlot(workflow) !== null
      ? `${WORKFLOW_MESSAGES.deferNoted} `
      : "";
  const unavailableNote = input.interpretationUnavailable
    ? `${WORKFLOW_MESSAGES.interpretationUnavailable} `
    : "";
  const prefix = `${intro}${amountNote}${deferNote}${unavailableNote}`;
  const response: ChatResponse = relativeAmount
    ? {
        type: "workflow_prompt",
        reply: `${prefix}${WORKFLOW_MESSAGES.relativeAmount}`,
        awaiting: "amount",
      }
    : merged.rejected !== null
      ? {
          type: "workflow_prompt",
          reply: `${prefix}${WORKFLOW_MESSAGES.invalid[merged.rejected]}`,
          awaiting: merged.rejected,
        }
      : pendingResponse(workflow, prefix, "ask");
  return {
    response,
    state: active(workflow),
    ...(account === undefined ? {} : { account }),
  };
}

/**
 * After authentication: runs the deterministic business operation and turns
 * its outcome into the user-facing reply. All business decisions (no-op,
 * ±30% rule, which side effect) are made in executeAuthenticatedAbschlagChange.
 */
async function decide(
  customerId: string,
  requestedAmount: number,
  operationId: string,
  { abschlag, log }: WorkflowDependencies,
): Promise<ChatTurn> {
  const outcome = await executeAuthenticatedAbschlagChange(
    { customerId, requestedAmount, operationId },
    abschlag,
  );

  switch (outcome.kind) {
    case "invalid_amount":
      // Unreachable: the workflow only stores amounts that passed isValidAbschlagAmount.
      throw new Error("Workflow reached a decision with an invalid amount");
    case "no_change":
      log.info("workflow.completed", { outcome: "no_change", operationId });
      return {
        response: {
          type: "no_change",
          reply: WORKFLOW_MESSAGES.noChange(outcome.currentAmount),
        },
        state: IDLE,
        account: verifiedAccount(outcome),
      };
    case "change_scheduled":
      log.info("abschlag.validation", { allowed: true, operationId });
      log.info("workflow.completed", {
        outcome: "change_scheduled",
        operationId,
      });
      return {
        response: {
          type: "abschlag_changed",
          reply: WORKFLOW_MESSAGES.changed(outcome.scheduledAmount),
          newAmount: outcome.scheduledAmount,
        },
        state: IDLE,
        account: verifiedAccount(outcome),
      };
    case "employee_callback":
      log.info("abschlag.validation", { allowed: false, operationId });
      log.info("workflow.completed", {
        outcome: "employee_callback",
        operationId,
      });
      return {
        response: {
          type: "employee_callback",
          reply: WORKFLOW_MESSAGES.employeeCallback,
        },
        state: IDLE,
        account: verifiedAccount(outcome),
      };
  }
}
