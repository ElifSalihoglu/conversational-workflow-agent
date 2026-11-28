import type { WorkflowSlot } from "../contract/chatApi";
import { credentialSecrets, missingCredentialSlots } from "../workflow/credentials";
import type { AuthenticatedBase, ConversationState, CredentialState } from "../workflow/types";

/**
 * Explicit, slot-based conversation state.
 *
 * The workflow records which business information has been collected, not
 * which single question was asked last, so one message may fill several
 * slots. The generic parts (WorkflowBase, credentials, ConversationState) are
 * defined in `workflow/types.ts`; this file holds the Abschlag-specific state.
 */
export type { ConversationState, CredentialState };

export type ChangeAbschlagWorkflow = AuthenticatedBase<"CHANGE_ABSCHLAG"> & {
  /** Validated amount (isValidAbschlagAmount), or null while missing. */
  readonly requestedAmount: number | null;
};

export const IDLE: ConversationState = { status: "idle" };

/** Credential values the workflow holds right now; see credentialSecrets. */
export function knownCredentialValues(workflow: ChangeAbschlagWorkflow): string[] {
  return credentialSecrets(workflow.credentials);
}

/** Missing slots in the order they are asked for: the amount, then the credentials. */
export function missingSlots(workflow: ChangeAbschlagWorkflow): WorkflowSlot[] {
  const missing: WorkflowSlot[] = [];
  if (workflow.requestedAmount === null) missing.push("amount");
  return [...missing, ...missingCredentialSlots(workflow.credentials)];
}
