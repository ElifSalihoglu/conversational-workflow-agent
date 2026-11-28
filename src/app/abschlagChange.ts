import { authenticateCustomer, findCustomerById } from "../data/customers";
import {
  isAbschlagChangeAllowed,
  isSameAbschlagAmount,
  isValidAbschlagAmount,
} from "../domain/abschlag";
import type { AbschlagService } from "./abschlagService";

/*
 * Deterministic business operation for an Abschlag change request.
 *
 *   credentials → authenticate → read authoritative current Abschlag
 *   → ±30% rule → exactly one effect through AbschlagService → outcome
 *
 * No LLM, conversation state or user-facing text is involved. The current
 * amount is always read from the customer data, never taken from the caller.
 *
 * Semantics (a new Abschlag applies from the following month): an allowed
 * change is scheduled; the current Abschlag stays unchanged until then. The
 * ±30% rule is always evaluated against the current amount, not a pending one.
 */

export type AbschlagChangeRequest = {
  readonly kundennummer: string;
  readonly plz: string;
  readonly requestedAmount: number;
  /** Identifies this logical operation; a retry with the same id has no second effect. */
  readonly operationId: string;
};

export type AuthenticatedAbschlagChangeRequest = {
  /** Kundennummer of an already authenticated customer. */
  readonly customerId: string;
  readonly requestedAmount: number;
  readonly operationId: string;
};

export type AbschlagChangeOutcome =
  | { readonly kind: "authentication_failed" }
  /** Not a positive, plausible amount in whole cents; nothing was evaluated. */
  | { readonly kind: "invalid_amount" }
  /** Requested amount equals the current one and no other change is pending. */
  | { readonly kind: "no_change"; readonly customerId: string; readonly currentAmount: number }
  | {
      readonly kind: "change_scheduled";
      readonly operationId: string;
      readonly customerId: string;
      /** Still the current Abschlag; the scheduled amount applies from next month. */
      readonly currentAmount: number;
      readonly scheduledAmount: number;
    }
  | {
      readonly kind: "employee_callback";
      readonly operationId: string;
      readonly customerId: string;
      readonly currentAmount: number;
      readonly requestedAmount: number;
    };

/** Full operation for a caller holding credentials. */
export async function executeAbschlagChange(
  { kundennummer, plz, requestedAmount, operationId }: AbschlagChangeRequest,
  service: AbschlagService,
): Promise<AbschlagChangeOutcome> {
  const customer = authenticateCustomer(kundennummer, plz);
  if (customer === null) {
    // Same outcome whichever credential was wrong; no customer data, no effect.
    return { kind: "authentication_failed" };
  }
  return executeAuthenticatedAbschlagChange(
    { customerId: customer.kundennummer, requestedAmount, operationId },
    service,
  );
}

/**
 * The operation after authentication. Only for callers that have already
 * authenticated this customer (e.g. the chat workflow, which clears the
 * credentials after authenticating). Never use it to authenticate.
 */
export async function executeAuthenticatedAbschlagChange(
  { customerId, requestedAmount, operationId }: AuthenticatedAbschlagChangeRequest,
  service: AbschlagService,
): Promise<Exclude<AbschlagChangeOutcome, { kind: "authentication_failed" }>> {
  if (!isValidAbschlagAmount(requestedAmount)) {
    return { kind: "invalid_amount" };
  }

  // Authoritative current amount, re-read on every operation.
  const customer = findCustomerById(customerId);
  if (customer === null) {
    throw new Error("Authenticated customer no longer exists");
  }
  const currentAmount = customer.abschlag;

  // A request for the current amount is a no-op only if nothing else is pending;
  // otherwise it is a real change back to the current amount.
  const scheduled = await service.getScheduledAbschlag(customerId);
  if (scheduled === null && isSameAbschlagAmount(requestedAmount, currentAmount)) {
    return { kind: "no_change", customerId, currentAmount };
  }

  const input = { customerId, requestedAmount, operationId };
  if (isAbschlagChangeAllowed(currentAmount, requestedAmount)) {
    await service.changeAbschlag(input);
    return { kind: "change_scheduled", operationId, customerId, currentAmount, scheduledAmount: requestedAmount };
  }

  await service.requestEmployeeCallback(input);
  return { kind: "employee_callback", operationId, customerId, currentAmount, requestedAmount };
}
