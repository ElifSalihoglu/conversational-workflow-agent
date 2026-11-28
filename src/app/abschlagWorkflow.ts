import type {
  AccountStatus,
  ChatResponse,
  WorkflowSlot,
} from "../contract/chatApi";
import { authenticateCustomer } from "../data/customers";
import { isSameAbschlagAmount } from "../domain/abschlag";
import type { Customer } from "../domain/customer";
import {
  IDLE,
  knownCredentialValues,
  missingSlots,
  type ChangeAbschlagWorkflow,
  type ConversationState,
} from "../conversation/state";
import type { ConversationMessage } from "../conversation/history";
import { getFaqAnswer } from "../data/faq";
import type { ConversationGenerator } from "../llm/conversation";
import type {
  WorkflowContext,
  WorkflowInterpretation,
  WorkflowInterpreter,
} from "../llm/workflowInterpreter";
import {
  isDegradable,
  llmErrorCategory,
  type LlmCallContext,
} from "../llm/reliability";
import { elapsedMs, type EventLogger } from "../observability/logger";
import { executeAuthenticatedAbschlagChange } from "./abschlagChange";
import { isResumeCue } from "./conversationGuard";
import { answerGeneral } from "./generalConversation";
import type { AbschlagService } from "./abschlagService";
import { WORKFLOW_MESSAGES } from "./workflowMessages";
import {
  collectCandidates,
  mergeCandidates,
  reclassifyCredential,
  type TurnInput,
} from "./slotCollection";
import {
  amountHasChangeEvidence,
  rejectedAmounts,
  rejectsAmount,
  extractSlots,
  executionCue,
  isCancelRequest,
  isUnambiguousSlotInput,
  type SlotCandidates,
  type SlotExtraction,
} from "./slots";

/*
 * Deterministic, slot-based CHANGE_ABSCHLAG workflow.
 *
 * Every turn: extract candidates → verify/validate → merge into state →
 * authenticate once both credentials are present → decide with the ±30%
 * rule once authenticated and an amount is known → exactly one side effect
 * through AbschlagService. The LLM is consulted only for messages the
 * deterministic parser cannot resolve, and only proposes an interpretation;
 * every decision and state transition is made here in code.
 */

export const MAX_AUTH_ATTEMPTS = 3;

export type ChatTurn = {
  readonly response: ChatResponse;
  readonly state: ConversationState;
  /** Set only when this turn changes the verification status shown to the client. */
  readonly account?: AccountStatus;
  /** Set only when a generated general answer was shown: the generator's updated context. */
  readonly chatContext?: readonly ConversationMessage[];
};

export type WorkflowDependencies = {
  readonly abschlag: AbschlagService;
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
const nextSlot = (workflow: ChangeAbschlagWorkflow): WorkflowSlot | null =>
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

/** Starts a new workflow after the router proposed CHANGE_ABSCHLAG. */
export async function startChangeAbschlag(
  proposedAmount: number | null,
  message: string,
  operationId: string,
  deps: WorkflowDependencies,
  history: readonly ConversationMessage[] = [],
): Promise<ChatTurn> {
  const workflow: ChangeAbschlagWorkflow = {
    type: "CHANGE_ABSCHLAG",
    requestedAmount: null,
    credentials: { status: "collecting", kundennummer: null, plz: null },
    failedAuthAttempts: 0,
    // "…auf 90 Euro ändern, aber noch nicht ausführen" defers from the first message on.
    executionOnHold: executionCue(message) === "defer",
    operationId,
  };
  deps.log.info("workflow.started", {
    workflowType: workflow.type,
    operationId,
  });
  if (workflow.executionOnHold)
    deps.log.info("workflow.execution_deferred", { operationId });
  const parsedStart = extractSlots(message, nextSlot(workflow));
  // "Nicht 90 Euro": a rejected amount is never taken from the first message.
  const extraction: SlotExtraction =
    parsedStart.candidates.amount !== undefined && rejectsAmount(message)
      ? { ...parsedStart, candidates: withoutAmount(parsedStart.candidates) }
      : parsedStart;
  // The router already interpreted this message; the interpreter only assigns ambiguous numbers.
  let interpreted: SlotCandidates | null = null;
  let interpretationUnavailable = false;
  if (extraction.ambiguous && deps.interpret !== undefined) {
    const outcome = await interpretTurn(
      workflow,
      message,
      history,
      "ambiguous",
      deps.interpret,
      deps.log,
      deps.llm,
    );
    interpretationUnavailable = outcome.unavailable;
    interpreted =
      outcome.interpretation.kind === "SLOT_VALUES"
        ? outcome.interpretation.values
        : {};
  }
  const turn = await processMessage(
    workflow,
    message,
    {
      extraction,
      interpreted,
      proposedAmount,
      deferredNow: workflow.executionOnHold,
      interpretationUnavailable,
      ambiguityUnresolved: extraction.ambiguous && !providesValues(interpreted),
    },
    deps,
    true,
  );
  // A new workflow always starts unverified, unless this very turn authenticated.
  return { ...turn, account: turn.account ?? UNVERIFIED };
}

/**
 * Repeats the prompt for the next missing slot after a small-talk
 * acknowledgement. Pure: the workflow is returned unchanged (no slot,
 * authentication, validation, side effect or new operationId).
 */
export function remindChangeAbschlag(
  workflow: ChangeAbschlagWorkflow,
  acknowledgement: string,
): ChatTurn {
  return {
    response: pendingResponse(workflow, `${acknowledgement} `, "ask"),
    state: active(workflow),
  };
}

/**
 * Handles a message while the workflow is active. Never calls the entry router.
 *
 * Simple values ("48213", "PLZ 50667", "95 Euro") are handled by the
 * deterministic parser alone. Only a message the parser cannot resolve on its
 * own (no value, ambiguous numbers, or a number in a sentence that may not
 * answer the question) is interpreted in context. The interpretation is a
 * proposal: FAQ answers come from the catalog, values are verified and
 * validated, and the workflow state is only changed by this module.
 */
export async function continueChangeAbschlag(
  current: ChangeAbschlagWorkflow,
  message: string,
  deps: WorkflowDependencies,
  history: readonly ConversationMessage[] = [],
): Promise<ChatTurn> {
  const { log } = deps;
  if (isCancelRequest(message)) {
    return cancel(current, "phrase", log);
  }

  // Execution permission is decided here from explicit wording, never by the model.
  const cue = executionCue(message);
  // "Okay, machen wir weiter": back to the paused workflow. Only repeats what is needed; never a go-ahead.
  if (cue === null && isResumeCue(message)) {
    log.info("workflow.resumed", {
      awaiting: nextSlot(current),
      operationId: current.operationId,
    });
    return {
      response: pendingResponse(
        current,
        `${WORKFLOW_MESSAGES.resumed} `,
        "ask",
      ),
      state: active(current),
    };
  }
  const workflow = applyExecutionCue(current, cue, log);

  const parsed = extractSlots(message, nextSlot(workflow), {
    amountKnown: workflow.requestedAmount !== null,
  });
  const reason = interpretationReason(parsed, message);
  // An amount the message does not tie to the change (another topic) is never taken from the parser,
  // and the interpreter's amount needs the same tie (see collectCandidates).
  const extraction: SlotExtraction =
    parsed.candidates.amount !== undefined &&
    (!amountHasChangeEvidence(message) || rejectsAmount(message))
      ? { ...parsed, candidates: withoutAmount(parsed.candidates) }
      : parsed;
  let interpreted: SlotCandidates | null = null;
  let interpretationUnavailable = false;
  // With a permission cue the meaning of the turn is known; the interpreter
  // may still help assign numbers, but cannot turn it into a cancel or a question.
  const valuesOnly = cue !== null;

  if (
    reason !== null &&
    !(valuesOnly && reason === "no_values") &&
    deps.interpret !== undefined
  ) {
    const outcome = await interpretTurn(
      workflow,
      message,
      history,
      reason,
      deps.interpret,
      log,
      deps.llm,
    );
    const proposed = outcome.interpretation;
    interpretationUnavailable = outcome.unavailable;
    const interpretation: WorkflowInterpretation =
      valuesOnly && proposed.kind !== "SLOT_VALUES"
        ? { kind: "UNCLEAR" }
        : proposed;
    // Labelled values in the message are never dropped for a question or a remark.
    const hasLabelledValues =
      reason === "ambiguous" && Object.keys(extraction.candidates).length > 0;
    switch (interpretation.kind) {
      case "CANCEL":
        return cancel(workflow, "interpreted", log);
      case "FAQ":
        if (hasLabelledValues) break;
        return interruption(workflow, "faq", log, {
          type: "faq",
          reply: `${getFaqAnswer(interpretation.faqId)}\n\n${pendingResponse(workflow, "", "resume").reply}`,
          faqId: interpretation.faqId,
        });
      case "GENERAL": {
        // Explicit workflow values (labelled, not merely guessed from the awaited slot) next to a general
        // question: ambiguous. Nothing is applied and nothing is answered; the customer is asked to separate them.
        const explicitValues =
          parsed.guessedSlot === null &&
          (Object.keys(parsed.candidates).length > 0 ||
            parsed.relativeAmount ||
            parsed.reclassifiedAs !== null);
        const resume = pendingResponse(workflow, "", "resume").reply;
        if (explicitValues) {
          return interruption(workflow, "mixed_intent", log, {
            type: "clarification",
            reply: `${WORKFLOW_MESSAGES.mixedIntent}

${resume}`,
          });
        }
        // Numbers in a general message are not workflow values; the workflow is returned unchanged.
        const general = await answerGeneral(message, {
          converse: deps.converse,
          chatContext: deps.chatContext ?? [],
          log,
          llm: deps.llm,
          declineReply: WORKFLOW_MESSAGES.notInFaq,
          unavailableReply: WORKFLOW_MESSAGES.generalUnavailable,
          secrets: knownCredentialValues(workflow),
          resume,
        });
        return {
          ...interruption(workflow, "general", log, general.response),
          ...(general.chatContext === undefined
            ? {}
            : { chatContext: general.chatContext }),
        };
      }
      case "UNSUPPORTED":
        if (hasLabelledValues) break;
        return interruption(workflow, "unsupported", log, {
          type: "fallback",
          reply: `${WORKFLOW_MESSAGES.notInFaq}\n\n${pendingResponse(workflow, "", "resume").reply}`,
        });
      case "SLOT_VALUES":
        interpreted = interpretation.values;
        break;
      case "UNCLEAR":
        break;
    }
    interpreted ??= {};
  }
  const deferredNow = workflow.executionOnHold && !current.executionOnHold;
  return processMessage(
    withoutRejectedAmount(workflow, message, log),
    message,
    {
      extraction,
      interpreted,
      proposedAmount: null,
      deferredNow,
      interpretationUnavailable,
      ambiguityUnresolved: extraction.ambiguous && !providesValues(interpreted),
    },
    deps,
    false,
  );
}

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

/** Puts the workflow on hold ("noch nichts ändern") or releases it ("jetzt ändern"). */
function applyExecutionCue(
  workflow: ChangeAbschlagWorkflow,
  cue: "defer" | "proceed" | null,
  log: EventLogger,
): ChangeAbschlagWorkflow {
  const onHold =
    cue === "defer"
      ? true
      : cue === "proceed"
        ? false
        : workflow.executionOnHold;
  if (onHold === workflow.executionOnHold) return workflow;
  log.info(
    onHold ? "workflow.execution_deferred" : "workflow.execution_released",
    {
      operationId: workflow.operationId,
    },
  );
  return { ...workflow, executionOnHold: onHold };
}

type InterpretationReason =
  "ambiguous" | "guessed_slot" | "no_values" | "not_slot_shaped";

/**
 * Why the parser's result is not enough on its own; null when it is. The parser
 * result is used alone only for unambiguous, state-appropriate input: a plain
 * value, a labelled credential, or an amount that is clearly about the change.
 */
function interpretationReason(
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

/** Whether the interpreter proposed at least one value (an empty proposal resolves nothing). */
function providesValues(interpreted: SlotCandidates | null): boolean {
  return (
    interpreted !== null &&
    Object.values(interpreted).some((value) => value !== undefined)
  );
}

function withoutAmount(candidates: SlotCandidates): SlotCandidates {
  const { amount: _amount, ...rest } = candidates;
  return rest;
}

/**
 * The only view of the workflow the model receives: slot names and flags,
 * the (non-sensitive) requested amount, and the digit-masked history.
 * Credential values are never included.
 */
export function toWorkflowContext(
  workflow: ChangeAbschlagWorkflow,
  history: readonly ConversationMessage[],
): WorkflowContext {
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

type InterpretationOutcome = {
  readonly interpretation: WorkflowInterpretation;
  /** The interpreter failed and was skipped; `interpretation` is then UNCLEAR. */
  readonly unavailable: boolean;
};

/**
 * Asks the interpreter. If it fails for a reason that can go away or that only
 * concerns this message (timeout, rate limit, network, server error, refusal,
 * incomplete or invalid output), the turn continues as if it had answered
 * UNCLEAR: nothing it could have proposed is used, ambiguous candidates and
 * the parser's guesses are dropped by the same code path, and only values the
 * parser validated on its own survive. Credential, quota and configuration
 * failures and unknown errors are not hidden: they propagate and the turn fails
 * without changing the stored state.
 */
async function interpretTurn(
  workflow: ChangeAbschlagWorkflow,
  message: string,
  history: readonly ConversationMessage[],
  reason: InterpretationReason,
  interpret: WorkflowInterpreter,
  log: EventLogger,
  llm?: LlmCallContext,
): Promise<InterpretationOutcome> {
  const start = performance.now();
  try {
    const interpretation = await interpret(
      message,
      toWorkflowContext(workflow, history),
      llm,
    );
    log.info("workflow.interpretation", {
      reason,
      kind: interpretation.kind,
      faqId: interpretation.kind === "FAQ" ? interpretation.faqId : null,
      historyMessages: history.length,
      latencyMs: elapsedMs(start),
      operationId: workflow.operationId,
    });
    return { interpretation, unavailable: false };
  } catch (error) {
    const category = llmErrorCategory(error);
    if (category === null || !isDegradable(category)) throw error;
    log.info("workflow.interpretation_unavailable", {
      reason,
      category,
      latencyMs: elapsedMs(start),
      historyMessages: history.length,
      operationId: workflow.operationId,
    });
    return { interpretation: { kind: "UNCLEAR" }, unavailable: true };
  }
}

/** Ends the workflow without any side effect. */
function cancel(
  workflow: ChangeAbschlagWorkflow,
  trigger: "phrase" | "interpreted",
  log: EventLogger,
): ChatTurn {
  log.info("workflow.completed", {
    outcome: "cancelled",
    trigger,
    operationId: workflow.operationId,
  });
  return {
    response: {
      type: "workflow_cancelled",
      reply: WORKFLOW_MESSAGES.cancelled,
    },
    state: IDLE,
  };
}

/** Answers a side question; the workflow is returned unchanged. */
function interruption(
  workflow: ChangeAbschlagWorkflow,
  kind: "faq" | "unsupported" | "general" | "mixed_intent",
  log: EventLogger,
  response: ChatResponse,
): ChatTurn {
  log.info("workflow.interrupted", {
    kind,
    awaiting: nextSlot(workflow),
    operationId: workflow.operationId,
  });
  return { response, state: active(workflow) };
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
  const { credentials } = workflow;
  if (
    !unresolved &&
    credentials.status === "collecting" &&
    credentials.kundennummer !== null &&
    credentials.plz !== null
  ) {
    const customer = authenticateCustomer(
      credentials.kundennummer,
      credentials.plz,
    );
    log.info("authentication.result", {
      success: customer !== null,
      operationId: workflow.operationId,
    });

    if (customer === null) {
      const attempts = workflow.failedAuthAttempts + 1;
      if (attempts >= MAX_AUTH_ATTEMPTS) {
        log.info("workflow.completed", {
          outcome: "authentication_locked",
          operationId: workflow.operationId,
        });
        return {
          response: {
            type: "authentication_failed",
            reply: WORKFLOW_MESSAGES.authFailedLocked,
            canRetry: false,
          },
          state: IDLE,
          account: UNVERIFIED,
        };
      }
      // Same message whichever value was wrong; the amount is kept.
      return {
        response: {
          type: "authentication_failed",
          reply: WORKFLOW_MESSAGES.authFailedRetry,
          canRetry: true,
        },
        state: active({
          ...workflow,
          credentials: { status: "collecting", kundennummer: null, plz: null },
          failedAuthAttempts: attempts,
        }),
        account: UNVERIFIED,
      };
    }

    workflow = {
      ...workflow,
      credentials: {
        status: "authenticated",
        customerId: customer.kundennummer,
      },
    };
    account = verifiedAccount(customer);
    justAuthenticated = true;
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
