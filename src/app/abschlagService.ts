/**
 * Controlled side-effect boundary for the Abschlag workflow.
 *
 * Callers must have authenticated the customer and applied the ±30% rule
 * before calling. Orchestration code and LLM output never touch customer
 * data directly; every effect goes through this service.
 *
 * Idempotency: each operationId is applied at most once. A retry with the
 * same operationId returns the stored result without a second effect.
 * Reusing an operationId for a different request is rejected.
 *
 * This implementation keeps effects and idempotency records in memory, for
 * tests and runs without a database; db/services.ts is the durable one.
 */

export type AbschlagOperationInput = {
  readonly customerId: string;
  readonly requestedAmount: number;
  readonly operationId: string;
};

export type AbschlagOperationResult =
  | {
      readonly kind: "change_scheduled";
      readonly operationId: string;
      readonly customerId: string;
      readonly newAmount: number;
    }
  | {
      readonly kind: "employee_callback";
      readonly operationId: string;
      readonly customerId: string;
      readonly requestedAmount: number;
    };

export type AbschlagService = {
  /** Schedules the new amount; per the FAQ it applies from next month. */
  changeAbschlag(input: AbschlagOperationInput): Promise<AbschlagOperationResult>;
  /** Registers an employee callback for a change outside the allowed range. */
  requestEmployeeCallback(input: AbschlagOperationInput): Promise<AbschlagOperationResult>;
  /** Amount scheduled for next month, or null if no change is pending. */
  getScheduledAbschlag(customerId: string): Promise<number | null>;
  /** The result of an applied operation, or null if this id has had no effect. */
  findOperation(operationId: string): Promise<AbschlagOperationResult | null>;
};

export class IdempotencyConflictError extends Error {
  constructor() {
    super("operationId was already used for a different request");
    this.name = "IdempotencyConflictError";
  }
}

/** One applied side effect; recorded for inspection in tests. */
export type AppliedEffect = AbschlagOperationResult;

export function createInMemoryAbschlagService(): AbschlagService & {
  /** Every effect actually applied (retries do not add entries). */
  readonly appliedEffects: readonly AppliedEffect[];
  /** Latest scheduled amount per customer. */
  readonly scheduledAbschlag: ReadonlyMap<string, number>;
} {
  const appliedEffects: AppliedEffect[] = [];
  const scheduledAbschlag = new Map<string, number>();
  const completedOperations = new Map<string, AbschlagOperationResult>();

  const runOnce = (
    result: AbschlagOperationResult,
    applyEffect: () => void,
  ): AbschlagOperationResult => {
    const previous = completedOperations.get(result.operationId);
    if (previous !== undefined) {
      if (JSON.stringify(previous) !== JSON.stringify(result)) {
        throw new IdempotencyConflictError();
      }
      return previous;
    }
    applyEffect();
    appliedEffects.push(result);
    completedOperations.set(result.operationId, result);
    return result;
  };

  return {
    appliedEffects,
    scheduledAbschlag,
    changeAbschlag: async ({ customerId, requestedAmount, operationId }) =>
      runOnce(
        { kind: "change_scheduled", operationId, customerId, newAmount: requestedAmount },
        () => scheduledAbschlag.set(customerId, requestedAmount),
      ),
    requestEmployeeCallback: async ({ customerId, requestedAmount, operationId }) =>
      runOnce(
        { kind: "employee_callback", operationId, customerId, requestedAmount },
        () => {
          // A real implementation would create a CRM/ticket entry here.
        },
      ),
    getScheduledAbschlag: async (customerId) => scheduledAbschlag.get(customerId) ?? null,
    findOperation: async (operationId) => completedOperations.get(operationId) ?? null,
  };
}
