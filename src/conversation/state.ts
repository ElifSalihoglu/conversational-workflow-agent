import type { WorkflowSlot } from "../contract/chatApi";
import type { CallbackTopic, CallbackWindow } from "../domain/callback";
import { credentialSecrets, missingCredentialSlots } from "../workflow/credentials";
import { IDLE, type AuthenticatedBase, type ConversationState, type CredentialState } from "../workflow/types";

/**
 * Explicit, slot-based conversation state.
 *
 * The workflow records which business information has been collected, not
 * which single question was asked last, so one message may fill several
 * slots. The generic parts (WorkflowBase, credentials, ConversationState) are
 * defined in `workflow/types.ts`; this file holds the Abschlag-specific state.
 */
export type { ConversationState, CredentialState };

/** The slots the Abschlag workflow and its parser deal with. */
export type AbschlagSlot = Extract<WorkflowSlot, "amount" | "kundennummer" | "plz">;

export type ChangeAbschlagWorkflow = AuthenticatedBase<"CHANGE_ABSCHLAG"> & {
  /** Validated amount (isValidAbschlagAmount), or null while missing. */
  readonly requestedAmount: number | null;
};

export type ScheduleCallbackWorkflow = AuthenticatedBase<"SCHEDULE_CALLBACK"> & {
  /** The topic of the callback, or null while missing. */
  readonly topic: CallbackTopic | null;
  /** The preferred time window, or null while missing. */
  readonly window: CallbackWindow | null;
};

export { IDLE };

/** Credential values the workflow holds right now; see credentialSecrets. */
export function knownCredentialValues(workflow: ChangeAbschlagWorkflow): string[] {
  return credentialSecrets(workflow.credentials);
}

/** Missing slots in the order they are asked for: the amount, then the credentials. */
export function missingSlots(workflow: ChangeAbschlagWorkflow): AbschlagSlot[] {
  const missing: AbschlagSlot[] = [];
  if (workflow.requestedAmount === null) missing.push("amount");
  return [...missing, ...missingCredentialSlots(workflow.credentials)];
}
