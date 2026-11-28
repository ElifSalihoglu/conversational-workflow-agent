import type { WorkflowSlot } from "../contract/chatApi";
import { missingSlots, type ChangeAbschlagWorkflow } from "../conversation/state";
import { isValidAbschlagAmount } from "../domain/abschlag";
import type { EventLogger } from "../observability/logger";
import {
  amountHasChangeEvidence,
  rejectsAmount,
  digitGroupsInText,
  isQuestionShaped,
  isValidKundennummer,
  isValidPlz,
  namesCredential,
  numbersInText,
  type SlotCandidates,
  type SlotExtraction,
} from "./slots";

/*
 * Slot collection: how the candidates of one message become the next
 * workflow state.
 *
 *   collectCandidates      combines parser, router and interpreter candidates
 *                          (model values must appear verbatim in the message)
 *   reclassifyCredential   moves a value between credential slots on request
 *   mergeCandidates        validates candidates and merges the valid ones
 *
 * Pure state transitions: no replies, no authentication, no side effects and
 * no dependency on the workflow or AbschlagService.
 */

export type TurnInput = {
  readonly extraction: SlotExtraction;
  /** Values proposed by the interpreter; null when it was not consulted. */
  readonly interpreted: SlotCandidates | null;
  /** Amount proposed by the entry router (first message only). */
  readonly proposedAmount: number | null;
  /** This message put the workflow on hold (acknowledged while values are still missing). */
  readonly deferredNow: boolean;
  /**
   * The interpreter was needed but failed: nothing it could have proposed was used,
   * and this turn must not authenticate or execute (see processMessage).
   */
  readonly interpretationUnavailable: boolean;
  /**
   * The message was ambiguous (conflicting or unassignable numbers) and nothing
   * resolved it. Values it carries are kept, but it must not authenticate or execute.
   */
  readonly ambiguityUnresolved: boolean;
};

/**
 * Combines parser, router and interpreter candidates. Parser values win;
 * router and interpreter values must appear verbatim in the message, or
 * they are discarded. Validation happens afterwards in mergeCandidates.
 */
export function collectCandidates(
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
    if (numbers.includes(proposedAmount) && !rejectsAmount(message)) {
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
    // Appearing literally is not enough: the message must tie the amount to the change itself.
    else if (!amountHasChangeEvidence(message)) discard("amount", "not_about_change");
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
    // Named by a label, or a statement (not a question) that answers the awaited slot or is about the change.
    else if (
      !namesCredential(message, slot) &&
      (isQuestionShaped(message) || !(slot === missing[0] || amountHasChangeEvidence(message)))
    ) {
      discard(slot, "not_about_credential");
    }
    else candidates[slot] = value;
  }
  return candidates;
}

/**
 * "das war meine PLZ": moves a value stored in the other credential slot,
 * only if the target slot is empty and the value fits it.
 */
export function reclassifyCredential(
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

export type MergeResult = {
  readonly workflow: ChangeAbschlagWorkflow;
  readonly rejected: WorkflowSlot | null;
};

/** Validates candidates and merges the valid ones into the workflow. */
export function mergeCandidates(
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
