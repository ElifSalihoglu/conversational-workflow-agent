import type { WorkflowSlot } from "../contract/chatApi";
import { authenticateCustomer } from "../data/customers";
import type { Customer } from "../domain/customer";
import type { EventLogger } from "../observability/logger";
import type { CredentialState } from "./types";

/*
 * Shared credential handling for workflows that authenticate (Kundennummer and
 * PLZ): collecting, merging, reclassifying, authenticating, lockout.
 *
 * Authentication is optional per workflow: these functions take the
 * CredentialState (and a failure counter), never a whole workflow, so a
 * workflow without credentials simply never calls them. Workflow-specific
 * parts stay with the workflow: which slots exist besides the credentials,
 * whether a message is about the workflow's own change, and every reply text.
 *
 * Pure state transitions plus event logging. Credential values are never
 * logged, and the only place that compares them with customer data is
 * authenticateStep.
 */

export const MAX_AUTH_ATTEMPTS = 3;

export type CredentialSlot = Extract<WorkflowSlot, "kundennummer" | "plz">;

export type CredentialCandidates = {
  kundennummer?: string;
  plz?: string;
};

/** Kundennummer: digits only, 3–12 characters (leading zeros kept). */
export function isValidKundennummer(value: string): boolean {
  return /^\d{3,12}$/.test(value);
}

/** German postal code: exactly five digits. */
export function isValidPlz(value: string): boolean {
  return /^\d{5}$/.test(value);
}

/**
 * How a customer labels a credential in a message ("Kundennummer ist doch 48213").
 * Each pattern captures the value in group 1; the `d` flag provides its position.
 * Filler words between label and value are allowed.
 */
export const CREDENTIAL_LABELS: readonly { readonly slot: CredentialSlot; readonly pattern: RegExp }[] = [
  { slot: "kundennummer", pattern: /\bkunde(?:nnummer|nnr)?\.?(?:\s*(?:ist|lautet|doch|eigentlich|aber|:|-))*\s*(\d+)/dgi },
  { slot: "plz", pattern: /\b(?:plz|postleitzahl)\.?(?:\s*(?:ist|lautet|doch|eigentlich|aber|:|-))*\s*(\d+)/dgi },
];

/** Whether a labelled credential of this kind (Kundennummer/PLZ) is named in the message. */
export function namesCredential(text: string, slot: CredentialSlot): boolean {
  return CREDENTIAL_LABELS.some((label) => label.slot === slot && new RegExp(label.pattern.source, "i").test(text));
}

export const initialCredentials = (): CredentialState => ({
  status: "collecting",
  kundennummer: null,
  plz: null,
});

/** Credential slots still missing, in the order they are asked for. */
export function missingCredentialSlots(credentials: CredentialState): CredentialSlot[] {
  if (credentials.status === "authenticated") return [];
  const missing: CredentialSlot[] = [];
  if (credentials.kundennummer === null) missing.push("kundennummer");
  if (credentials.plz === null) missing.push("plz");
  return missing;
}

/**
 * Credential values held right now (collected Kundennummer and PLZ, or the
 * authenticated customer id). Used only to keep them out of text that leaves
 * the process for the general conversation model.
 */
export function credentialSecrets(credentials: CredentialState): string[] {
  const values =
    credentials.status === "authenticated"
      ? [credentials.customerId]
      : [credentials.kundennummer, credentials.plz];
  return values.filter((value): value is string => value !== null);
}

/**
 * Accepts the credential values an interpreter proposed. They are only
 * proposals: a value must appear literally in the message, its slot must still
 * be missing, and the message must tie it to the credential, either by a label
 * or as a statement (not a question) that answers the awaited slot or is about
 * the workflow's own change. A value the parser already found is not replaced.
 *
 * `missing` is the workflow's own missing slots in asking order (the first one
 * is the awaited slot); `aboutWorkflow` says whether the message is about the
 * workflow's change, which only the workflow can judge.
 */
export function collectInterpretedCredentials(
  input: {
    readonly message: string;
    readonly interpreted: CredentialCandidates;
    readonly parsed: CredentialCandidates;
    readonly missing: readonly WorkflowSlot[];
    readonly aboutWorkflow: boolean;
    /** The message is a question or request for an explanation; only a label can tie a value to a credential then. */
    readonly questionShaped: boolean;
  },
  log: EventLogger,
): CredentialCandidates {
  const { message, interpreted, parsed, missing, aboutWorkflow, questionShaped } = input;
  const accepted: CredentialCandidates = {};
  const digitGroups: string[] = message.match(/\d+/g) ?? [];
  const discard = (slot: CredentialSlot, reason: string) =>
    log.info("workflow.candidate_discarded", { slot, source: "llm", reason });

  for (const slot of ["kundennummer", "plz"] as const) {
    const value = interpreted[slot];
    if (value === undefined || parsed[slot] !== undefined) continue;
    if (!missing.includes(slot)) discard(slot, "not_missing");
    else if (!digitGroups.includes(value)) discard(slot, "not_in_message");
    // Named by a label, or a statement (not a question) that answers the awaited slot or is about the change.
    else if (
      !namesCredential(message, slot) &&
      (questionShaped || !(slot === missing[0] || aboutWorkflow))
    ) {
      discard(slot, "not_about_credential");
    } else accepted[slot] = value;
  }
  return accepted;
}

export type CredentialMerge = {
  readonly credentials: CredentialState;
  /** The first credential slot whose candidate failed validation, if any. */
  readonly rejected: CredentialSlot | null;
};

/** Validates credential candidates and merges the valid ones. Ignored once authenticated. */
export function mergeCredentials(
  credentials: CredentialState,
  candidates: CredentialCandidates,
  log: EventLogger,
): CredentialMerge {
  if (credentials.status !== "collecting") return { credentials, rejected: null };
  let { kundennummer, plz } = credentials;
  let rejected: CredentialSlot | null = null;
  const reject = (slot: CredentialSlot) => {
    log.info("workflow.slot_rejected", { slot });
    rejected ??= slot;
  };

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
  return { credentials: { status: "collecting", kundennummer, plz }, rejected };
}

/**
 * "das war meine PLZ": moves a value stored in the other credential slot, only
 * if the target slot is empty and the value fits it. Returns the same object
 * when nothing moved.
 */
export function reclassifyCredentials(
  credentials: CredentialState,
  to: CredentialSlot | null,
  log: EventLogger,
): CredentialState {
  if (to === null || credentials.status !== "collecting") return credentials;
  const { kundennummer, plz } = credentials;
  if (to === "plz" && kundennummer !== null && plz === null && isValidPlz(kundennummer)) {
    log.info("workflow.slot_reclassified", { from: "kundennummer", to: "plz" });
    return { status: "collecting", kundennummer: null, plz: kundennummer };
  }
  if (to === "kundennummer" && plz !== null && kundennummer === null && isValidKundennummer(plz)) {
    log.info("workflow.slot_reclassified", { from: "plz", to: "kundennummer" });
    return { status: "collecting", kundennummer: plz, plz: null };
  }
  return credentials;
}

export type AuthenticationStep =
  /** Nothing to do: the credentials are incomplete, or the customer is already authenticated. */
  | { readonly kind: "skipped" }
  /** Both credentials matched; they are replaced by the customer id. */
  | { readonly kind: "authenticated"; readonly credentials: CredentialState; readonly customer: Customer }
  /** No match; the credentials are cleared and the counter raised. The same outcome whichever value was wrong. */
  | { readonly kind: "retry"; readonly credentials: CredentialState; readonly failedAuthAttempts: number }
  /** Too many failed attempts: the workflow must end without any side effect. */
  | { readonly kind: "locked" };

/** Limit on failed authentications across workflows and conversations, supplied by the caller. */
export type AuthThrottle = {
  /** Throws if no further attempt is allowed now. */
  assertAllowed(): void;
  recordFailure(): void;
};

/**
 * Authenticates as soon as both credentials are present. The collected values
 * are cleared whatever the outcome. Reply texts, the account status and what
 * happens to the workflow afterwards are the caller's.
 */
export function authenticateStep(
  { credentials, failedAuthAttempts }: { readonly credentials: CredentialState; readonly failedAuthAttempts: number },
  operationId: string,
  log: EventLogger,
  throttle?: AuthThrottle,
): AuthenticationStep {
  if (credentials.status !== "collecting" || credentials.kundennummer === null || credentials.plz === null) {
    return { kind: "skipped" };
  }
  // Check, comparison and count happen without an await in between, so parallel turns cannot slip past.
  throttle?.assertAllowed();
  const customer = authenticateCustomer(credentials.kundennummer, credentials.plz);
  log.info("authentication.result", { success: customer !== null, operationId });
  if (customer !== null) {
    return {
      kind: "authenticated",
      credentials: { status: "authenticated", customerId: customer.kundennummer },
      customer,
    };
  }
  throttle?.recordFailure();
  const attempts = failedAuthAttempts + 1;
  if (attempts >= MAX_AUTH_ATTEMPTS) {
    log.info("workflow.completed", { outcome: "authentication_locked", operationId });
    return { kind: "locked" };
  }
  return { kind: "retry", credentials: initialCredentials(), failedAuthAttempts: attempts };
}
