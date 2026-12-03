import type { CallbackTopic, CallbackWindow } from "../domain/callback";
import { IdempotencyConflictError } from "./abschlagService";

/**
 * Controlled side-effect boundary for the callback workflow.
 *
 * Callers must have authenticated the customer before calling. Every effect
 * goes through this service, never through orchestration code or model output.
 *
 * Idempotency: each operationId is applied at most once. A retry with the same
 * operationId returns the stored result without a second effect. Reusing an
 * operationId for a different request is rejected.
 *
 * This implementation keeps effects and idempotency records in memory, for
 * tests and runs without a database; db/services.ts is the durable one.
 */

export type CallbackInput = {
  readonly customerId: string;
  readonly topic: CallbackTopic;
  readonly window: CallbackWindow;
  readonly operationId: string;
};

export type CallbackResult = CallbackInput & { readonly kind: "callback_scheduled" };

export type CallbackService = {
  /** Registers a callback request for the customer. */
  scheduleCallback(input: CallbackInput): Promise<CallbackResult>;
  /** The result of an applied operation, or null if this id has had no effect. */
  findOperation(operationId: string): Promise<CallbackResult | null>;
};

/** The side-effect service of the callback workflow. */
export type CallbackServices = { readonly callback: CallbackService };

export function createInMemoryCallbackService(): CallbackService & {
  /** Every callback actually registered (retries do not add entries). */
  readonly scheduledCallbacks: readonly CallbackResult[];
} {
  const scheduledCallbacks: CallbackResult[] = [];
  const completedOperations = new Map<string, CallbackResult>();
  return {
    scheduledCallbacks,
    findOperation: async (operationId) => completedOperations.get(operationId) ?? null,
    scheduleCallback: async ({ customerId, topic, window, operationId }) => {
      const result: CallbackResult = { kind: "callback_scheduled", customerId, topic, window, operationId };
      const previous = completedOperations.get(operationId);
      if (previous !== undefined) {
        if (JSON.stringify(previous) !== JSON.stringify(result)) throw new IdempotencyConflictError();
        return previous;
      }
      // A real implementation would create a CRM/ticket entry here.
      scheduledCallbacks.push(result);
      completedOperations.set(operationId, result);
      return result;
    },
  };
}
