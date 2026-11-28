import type { WorkflowSlot } from "../contract/chatApi";

/**
 * Explicit, slot-based conversation state.
 *
 * The workflow records which business information has been collected, not
 * which single question was asked last, so one message may fill several
 * slots. Credentials are transient: they are held only until an
 * authentication attempt and are then replaced by the customer id (success)
 * or cleared (failure). The union makes "authenticated but still holding a
 * PLZ" unrepresentable.
 */
export type CredentialState =
  | {
      readonly status: "collecting";
      readonly kundennummer: string | null;
      readonly plz: string | null;
    }
  | { readonly status: "authenticated"; readonly customerId: string };

export type ChangeAbschlagWorkflow = {
  readonly type: "CHANGE_ABSCHLAG";
  /** Validated amount (isValidAbschlagAmount), or null while missing. */
  readonly requestedAmount: number | null;
  readonly credentials: CredentialState;
  readonly failedAuthAttempts: number;
  /**
   * The customer asked not to execute yet ("bitte noch nichts ändern").
   * Collection and authentication continue, but no side effect runs until an
   * explicit go-ahead ("jetzt ändern") clears it. Set and cleared only by
   * deterministic cue detection, never by model output.
   */
  readonly executionOnHold: boolean;
  /**
   * One logical mutation per workflow instance. Stored from the start so a
   * retried final turn reuses it and the mutation is applied at most once.
   */
  readonly operationId: string;
};

export type ConversationState =
  | { readonly status: "idle" }
  | { readonly status: "active"; readonly workflow: ChangeAbschlagWorkflow };

export const IDLE: ConversationState = { status: "idle" };

/**
 * Credential values the workflow holds right now (collected Kundennummer and
 * PLZ, or the authenticated customer id). Used only to keep them out of text
 * that leaves the process for the general conversation model.
 */
export function knownCredentialValues(workflow: ChangeAbschlagWorkflow): string[] {
  const { credentials } = workflow;
  const values =
    credentials.status === "authenticated" ? [credentials.customerId] : [credentials.kundennummer, credentials.plz];
  return values.filter((value): value is string => value !== null);
}

/** Missing slots in the order they are asked for. */
export function missingSlots(workflow: ChangeAbschlagWorkflow): WorkflowSlot[] {
  const missing: WorkflowSlot[] = [];
  if (workflow.requestedAmount === null) missing.push("amount");
  if (workflow.credentials.status === "collecting") {
    if (workflow.credentials.kundennummer === null) missing.push("kundennummer");
    if (workflow.credentials.plz === null) missing.push("plz");
  }
  return missing;
}
