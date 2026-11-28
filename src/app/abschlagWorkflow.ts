import { authenticateCustomer } from "../data/customers";
import { isSameAbschlagAmount, isValidAbschlagAmount } from "../domain/abschlag";
import type { Customer } from "../domain/customer";
import {
  IDLE,
  missingSlots,
  type ChangeAbschlagWorkflow,
  type ConversationState,
  type WorkflowSlot,
} from "../conversation/state";
import type { ConversationMessage } from "../conversation/history";
import { getFaqAnswer } from "../data/faq";
import type {
  WorkflowContext,
  WorkflowInterpretation,
  WorkflowInterpreter,
} from "../llm/workflowInterpreter";
import { elapsedMs, type EventLogger } from "../observability/logger";
import { executeAuthenticatedAbschlagChange } from "./abschlagChange";
import type { AbschlagService } from "./abschlagService";
import type { AccountStatus, ChatResponse } from "./response";
import {
  digitGroupsInText,
  extractSlots,
  executionCue,
  isCancelRequest,
  isValidKundennummer,
  isValidPlz,
  numbersInText,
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
};

export type WorkflowDependencies = {
  readonly abschlag: AbschlagService;
  /** Optional context-aware LLM interpreter for messages the parser cannot resolve. */
  readonly interpret?: WorkflowInterpreter;
  readonly log: EventLogger;
};

const UNVERIFIED: AccountStatus = { verified: false };

const euro = new Intl.NumberFormat("de-DE", {
  style: "currency",
  currency: "EUR",
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

export const WORKFLOW_MESSAGES = {
  ask: {
    amount: "Auf welchen Betrag möchten Sie Ihren Abschlag ändern?",
    kundennummer: "Bitte geben Sie Ihre Kundennummer an.",
    plz: "Bitte geben Sie Ihre PLZ an.",
  },
  invalid: {
    amount: "Bitte nennen Sie einen gültigen monatlichen Betrag in Euro, zum Beispiel „90 €“.",
    kundennummer: "Ich konnte keine gültige Kundennummer erkennen. Bitte geben Sie Ihre Kundennummer an (nur Ziffern).",
    plz: "Bitte geben Sie Ihre fünfstellige PLZ an.",
  },
  relativeAmount:
    "Eine Änderung um einen Betrag oder Prozentsatz kann ich nicht berechnen. Bitte nennen Sie den gewünschten neuen monatlichen Betrag, zum Beispiel „90 €“.",
  started: "Gerne.",
  authenticated: "Vielen Dank, Ihre Identität ist bestätigt.",
  authFailedRetry:
    "Die Angaben konnten nicht bestätigt werden. Bitte geben Sie Ihre Kundennummer und PLZ erneut an.",
  authFailedLocked:
    "Die Angaben konnten nicht bestätigt werden. Aus Sicherheitsgründen habe ich den Vorgang beendet. Bitte wenden Sie sich an unseren Kundenservice.",
  changed: (amount: number) =>
    `Ihr Abschlag wurde auf ${euro.format(amount)} geändert. Der neue Abschlag gilt ab dem nächsten Monat.`,
  noChange: (amount: number) =>
    `Ihr Abschlag beträgt bereits ${euro.format(amount)}. Es ist keine Änderung erforderlich.`,
  employeeCallback:
    "Der gewünschte Betrag weicht um mehr als 30 % von Ihrem aktuellen Abschlag ab. Diese Änderung kann ich nicht automatisch vornehmen – ein Mitarbeiter wird sich bei Ihnen melden.",
  cancelled: "Die Änderung wurde abgebrochen. Wie kann ich Ihnen sonst helfen?",
  amountUpdated: (amount: number) => `Der gewünschte Betrag ist jetzt ${euro.format(amount)}.`,
  /** After a side question: what is still needed to continue. */
  resume: {
    amount: "Um mit der Änderung fortzufahren, nennen Sie mir bitte noch den gewünschten Betrag.",
    kundennummer: "Um mit der Änderung fortzufahren, nennen Sie mir bitte noch Ihre Kundennummer.",
    plz: "Um mit der Änderung fortzufahren, nennen Sie mir bitte noch Ihre PLZ.",
  },
  notInFaq: "Dazu finde ich in den vorliegenden FAQ keine Information.",
  /** Everything is collected, but the customer asked to wait. */
  onHold: (amount: number) =>
    `Ihre Angaben für die Änderung auf ${euro.format(amount)} sind vollständig. Ich habe noch nichts geändert. Wenn ich fortfahren soll, schreiben Sie bitte „jetzt ändern“; zum Abbrechen „abbrechen“.`,
  /** A defer request while information is still missing. */
  deferNoted: "Verstanden, ich nehme noch keine Änderung vor, bis Sie es bestätigen.",
} as const;

function active(workflow: ChangeAbschlagWorkflow): ConversationState {
  return { status: "active", workflow };
}

const verifiedAccount = (
  customer: Customer | { readonly customerId: string; readonly currentAmount: number },
): AccountStatus =>
  "kundennummer" in customer
    ? { verified: true, kundennummer: customer.kundennummer, abschlag: customer.abschlag }
    : { verified: true, kundennummer: customer.customerId, abschlag: customer.currentAmount };

/**
 * The slot the workflow asks for next, or null when everything is collected.
 * An active workflow misses at least one slot unless execution is on hold.
 */
const nextSlot = (workflow: ChangeAbschlagWorkflow): WorkflowSlot | null => missingSlots(workflow)[0] ?? null;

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
    return { type: "workflow_on_hold", reply: `${prefix}${WORKFLOW_MESSAGES.onHold(workflow.requestedAmount)}` };
  }
  return { type: "workflow_prompt", reply: `${prefix}${WORKFLOW_MESSAGES[style][slot]}`, awaiting: slot };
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
  deps.log.info("workflow.started", { workflowType: workflow.type, operationId });
  if (workflow.executionOnHold) deps.log.info("workflow.execution_deferred", { operationId });
  const extraction = extractSlots(message, nextSlot(workflow));
  // The router already interpreted this message; the interpreter only assigns ambiguous numbers.
  let interpreted: SlotCandidates | null = null;
  if (extraction.ambiguous && deps.interpret !== undefined) {
    const interpretation = await interpretTurn(workflow, message, history, "ambiguous", deps.interpret, deps.log);
    interpreted = interpretation.kind === "SLOT_VALUES" ? interpretation.values : {};
  }
  const turn = await processMessage(
    workflow,
    message,
    { extraction, interpreted, proposedAmount, deferredNow: workflow.executionOnHold },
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
export function remindChangeAbschlag(workflow: ChangeAbschlagWorkflow, acknowledgement: string): ChatTurn {
  return { response: pendingResponse(workflow, `${acknowledgement} `, "ask"), state: active(workflow) };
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
  const workflow = applyExecutionCue(current, cue, log);

  const extraction = extractSlots(message, nextSlot(workflow), {
    amountKnown: workflow.requestedAmount !== null,
  });
  const reason = interpretationReason(extraction);
  let interpreted: SlotCandidates | null = null;
  // With a permission cue the meaning of the turn is known; the interpreter
  // may still help assign numbers, but cannot turn it into a cancel or a question.
  const valuesOnly = cue !== null;

  if (reason !== null && !(valuesOnly && reason === "no_values") && deps.interpret !== undefined) {
    const proposed = await interpretTurn(workflow, message, history, reason, deps.interpret, log);
    const interpretation: WorkflowInterpretation =
      valuesOnly && proposed.kind !== "SLOT_VALUES" ? { kind: "UNCLEAR" } : proposed;
    // Labelled values in the message are never dropped for a question or a remark.
    const hasLabelledValues = reason === "ambiguous" && Object.keys(extraction.candidates).length > 0;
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
  return processMessage(workflow, message, { extraction, interpreted, proposedAmount: null, deferredNow }, deps, false);
}

/** Puts the workflow on hold ("noch nichts ändern") or releases it ("jetzt ändern"). */
function applyExecutionCue(
  workflow: ChangeAbschlagWorkflow,
  cue: "defer" | "proceed" | null,
  log: EventLogger,
): ChangeAbschlagWorkflow {
  const onHold = cue === "defer" ? true : cue === "proceed" ? false : workflow.executionOnHold;
  if (onHold === workflow.executionOnHold) return workflow;
  log.info(onHold ? "workflow.execution_deferred" : "workflow.execution_released", {
    operationId: workflow.operationId,
  });
  return { ...workflow, executionOnHold: onHold };
}

type InterpretationReason = "ambiguous" | "guessed_slot" | "no_values";

/** Why the parser's result is not enough on its own; null when it is. */
function interpretationReason(extraction: SlotExtraction): InterpretationReason | null {
  if (extraction.ambiguous) return "ambiguous";
  if (extraction.guessedSlot !== null) return "guessed_slot";
  const nothingFound =
    Object.keys(extraction.candidates).length === 0 &&
    !extraction.relativeAmount &&
    extraction.reclassifiedAs === null;
  return nothingFound ? "no_values" : null;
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
      ? (["kundennummer", "plz"] as const).filter((slot) => credentials[slot] !== null)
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

async function interpretTurn(
  workflow: ChangeAbschlagWorkflow,
  message: string,
  history: readonly ConversationMessage[],
  reason: InterpretationReason,
  interpret: WorkflowInterpreter,
  log: EventLogger,
): Promise<WorkflowInterpretation> {
  const start = performance.now();
  const interpretation = await interpret(message, toWorkflowContext(workflow, history));
  log.info("workflow.interpretation", {
    reason,
    kind: interpretation.kind,
    faqId: interpretation.kind === "FAQ" ? interpretation.faqId : null,
    historyMessages: history.length,
    latencyMs: elapsedMs(start),
    operationId: workflow.operationId,
  });
  return interpretation;
}

/** Ends the workflow without any side effect. */
function cancel(workflow: ChangeAbschlagWorkflow, trigger: "phrase" | "interpreted", log: EventLogger): ChatTurn {
  log.info("workflow.completed", { outcome: "cancelled", trigger, operationId: workflow.operationId });
  return { response: { type: "workflow_cancelled", reply: WORKFLOW_MESSAGES.cancelled }, state: IDLE };
}

/** Answers a side question; the workflow is returned unchanged. */
function interruption(
  workflow: ChangeAbschlagWorkflow,
  kind: "faq" | "unsupported",
  log: EventLogger,
  response: ChatResponse,
): ChatTurn {
  log.info("workflow.interrupted", { kind, awaiting: nextSlot(workflow), operationId: workflow.operationId });
  return { response, state: active(workflow) };
}

type TurnInput = {
  readonly extraction: SlotExtraction;
  /** Values proposed by the interpreter; null when it was not consulted. */
  readonly interpreted: SlotCandidates | null;
  /** Amount proposed by the entry router (first message only). */
  readonly proposedAmount: number | null;
  /** This message put the workflow on hold (acknowledged while values are still missing). */
  readonly deferredNow: boolean;
};

/**
 * Combines parser, router and interpreter candidates. Parser values win;
 * router and interpreter values must appear verbatim in the message, or
 * they are discarded. Validation happens afterwards in mergeCandidates.
 */
function collectCandidates(
  workflow: ChangeAbschlagWorkflow,
  message: string,
  { extraction, interpreted, proposedAmount }: TurnInput,
  log: EventLogger,
): SlotCandidates {
  const { relativeAmount } = extraction;
  const candidates: SlotCandidates = { ...extraction.candidates };
  const numbers = numbersInText(message);
  const digitGroups = digitGroupsInText(message);

  // A relative change is unsupported: no source (parser, router, interpreter)
  // may supply an amount from this message.
  if (candidates.amount === undefined && proposedAmount !== null && !relativeAmount) {
    if (numbers.includes(proposedAmount)) {
      candidates.amount = proposedAmount;
    } else {
      log.info("workflow.candidate_discarded", { slot: "amount", source: "router" });
    }
  }

  if (interpreted === null) return candidates;

  // The interpretation replaces the parser's guess from the awaited slot.
  if (extraction.guessedSlot !== null) delete candidates[extraction.guessedSlot];

  const discard = (slot: WorkflowSlot, reason: string) =>
    log.info("workflow.candidate_discarded", { slot, source: "llm", reason });

  // One number cannot be two values at once ("100" as amount and Kundennummer).
  const { amount, kundennummer, plz } = interpreted;
  const credentialTokens = [kundennummer, plz].filter((value) => value !== undefined);
  if (
    (amount !== undefined && credentialTokens.some((token) => Number(token) === amount)) ||
    (kundennummer !== undefined && kundennummer === plz)
  ) {
    discard("amount", "conflict");
    return candidates;
  }

  if (amount !== undefined && candidates.amount === undefined) {
    if (relativeAmount) discard("amount", "relative_amount");
    else if (!numbers.includes(amount)) discard("amount", "not_in_message");
    // Allowed even when an amount is known: this is how an amount is corrected.
    else candidates.amount = amount;
  }

  // Credentials only for slots that are still missing; a collected value is not overwritten.
  const missing = missingSlots(workflow);
  for (const [slot, value] of [
    ["kundennummer", kundennummer],
    ["plz", plz],
  ] as const) {
    if (value === undefined || candidates[slot] !== undefined) continue;
    if (!missing.includes(slot)) discard(slot, "not_missing");
    else if (!digitGroups.includes(value)) discard(slot, "not_in_message");
    else candidates[slot] = value;
  }
  return candidates;
}

/**
 * "das war meine PLZ": moves a value stored in the other credential slot,
 * only if the target slot is empty and the value fits it.
 */
function reclassifyCredential(
  workflow: ChangeAbschlagWorkflow,
  to: "plz" | "kundennummer" | null,
  log: EventLogger,
): ChangeAbschlagWorkflow {
  const { credentials } = workflow;
  if (to === null || credentials.status !== "collecting") return workflow;
  const { kundennummer, plz } = credentials;
  if (to === "plz" && kundennummer !== null && plz === null && isValidPlz(kundennummer)) {
    log.info("workflow.slot_reclassified", { from: "kundennummer", to: "plz" });
    return { ...workflow, credentials: { status: "collecting", kundennummer: null, plz: kundennummer } };
  }
  if (to === "kundennummer" && plz !== null && kundennummer === null && isValidKundennummer(plz)) {
    log.info("workflow.slot_reclassified", { from: "plz", to: "kundennummer" });
    return { ...workflow, credentials: { status: "collecting", kundennummer: plz, plz: null } };
  }
  return workflow;
}

type MergeResult = {
  readonly workflow: ChangeAbschlagWorkflow;
  readonly rejected: WorkflowSlot | null;
};

/** Validates candidates and merges the valid ones into the workflow. */
function mergeCandidates(
  workflow: ChangeAbschlagWorkflow,
  candidates: SlotCandidates,
  log: EventLogger,
): MergeResult {
  let { requestedAmount, credentials } = workflow;
  let rejected: WorkflowSlot | null = null;
  const reject = (slot: WorkflowSlot) => {
    log.info("workflow.slot_rejected", { slot });
    rejected ??= slot;
  };

  if (candidates.amount !== undefined) {
    if (isValidAbschlagAmount(candidates.amount)) {
      requestedAmount = candidates.amount;
      log.info("workflow.slot_collected", { slot: "amount" });
    } else {
      reject("amount");
    }
  }

  // Credential candidates are ignored once the customer is authenticated.
  if (credentials.status === "collecting") {
    let { kundennummer, plz } = credentials;
    if (candidates.kundennummer !== undefined) {
      if (isValidKundennummer(candidates.kundennummer)) {
        kundennummer = candidates.kundennummer;
        log.info("workflow.slot_collected", { slot: "kundennummer" });
      } else {
        reject("kundennummer");
      }
    }
    if (candidates.plz !== undefined) {
      if (isValidPlz(candidates.plz)) {
        plz = candidates.plz;
        log.info("workflow.slot_collected", { slot: "plz" });
      } else {
        reject("plz");
      }
    }
    credentials = { status: "collecting", kundennummer, plz };
  }

  return { workflow: { ...workflow, requestedAmount, credentials }, rejected };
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
    log.info("workflow.slot_rejected", { slot: "amount", reason: "relative_amount" });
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

  // Authenticate as soon as both credentials are present; they are cleared either way.
  const { credentials } = workflow;
  if (
    credentials.status === "collecting" &&
    credentials.kundennummer !== null &&
    credentials.plz !== null
  ) {
    const customer = authenticateCustomer(credentials.kundennummer, credentials.plz);
    log.info("authentication.result", { success: customer !== null, operationId: workflow.operationId });

    if (customer === null) {
      const attempts = workflow.failedAuthAttempts + 1;
      if (attempts >= MAX_AUTH_ATTEMPTS) {
        log.info("workflow.completed", { outcome: "authentication_locked", operationId: workflow.operationId });
        return {
          response: { type: "authentication_failed", reply: WORKFLOW_MESSAGES.authFailedLocked, canRetry: false },
          state: IDLE,
          account: UNVERIFIED,
        };
      }
      // Same message whichever value was wrong; the amount is kept.
      return {
        response: { type: "authentication_failed", reply: WORKFLOW_MESSAGES.authFailedRetry, canRetry: true },
        state: active({
          ...workflow,
          credentials: { status: "collecting", kundennummer: null, plz: null },
          failedAuthAttempts: attempts,
        }),
        account: UNVERIFIED,
      };
    }

    workflow = { ...workflow, credentials: { status: "authenticated", customerId: customer.kundennummer } };
    account = verifiedAccount(customer);
    justAuthenticated = true;
  }

  // Complete information is not permission: a workflow on hold never executes.
  if (
    workflow.credentials.status === "authenticated" &&
    workflow.requestedAmount !== null &&
    !workflow.executionOnHold
  ) {
    return decide(workflow.credentials.customerId, workflow.requestedAmount, workflow.operationId, deps);
  }

  // Still collecting or on hold: explain a rejected value, otherwise ask for what is missing.
  const intro = justAuthenticated
    ? `${WORKFLOW_MESSAGES.authenticated} `
    : isStart
      ? `${WORKFLOW_MESSAGES.started} `
      : "";
  // A corrected amount is confirmed back, so a misunderstanding is visible before it is used.
  const amountNote = updatedAmount === null ? "" : `${WORKFLOW_MESSAGES.amountUpdated(updatedAmount)} `;
  // Acknowledge a fresh defer request while information is still missing.
  const deferNote = input.deferredNow && nextSlot(workflow) !== null ? `${WORKFLOW_MESSAGES.deferNoted} ` : "";
  const prefix = `${intro}${amountNote}${deferNote}`;
  const response: ChatResponse = relativeAmount
    ? { type: "workflow_prompt", reply: `${prefix}${WORKFLOW_MESSAGES.relativeAmount}`, awaiting: "amount" }
    : merged.rejected !== null
      ? { type: "workflow_prompt", reply: `${prefix}${WORKFLOW_MESSAGES.invalid[merged.rejected]}`, awaiting: merged.rejected }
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
        response: { type: "no_change", reply: WORKFLOW_MESSAGES.noChange(outcome.currentAmount) },
        state: IDLE,
        account: verifiedAccount(outcome),
      };
    case "change_scheduled":
      log.info("abschlag.validation", { allowed: true, operationId });
      log.info("workflow.completed", { outcome: "change_scheduled", operationId });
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
      log.info("workflow.completed", { outcome: "employee_callback", operationId });
      return {
        response: { type: "employee_callback", reply: WORKFLOW_MESSAGES.employeeCallback },
        state: IDLE,
        account: verifiedAccount(outcome),
      };
  }
}
