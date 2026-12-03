/*
 * The workflow services on PostgreSQL. Each operation writes its idempotency
 * record and its effect in one transaction: both exist afterwards, or neither.
 */
import type pg from "pg";
import { IdempotencyConflictError, type AbschlagOperationResult, type AbschlagService } from "../app/abschlagService";
import type { CallbackResult, CallbackService } from "../app/callbackService";
import type { CallbackTopic, CallbackWindow } from "../domain/callback";
import { inTransaction } from "./transaction";

type Operation = {
  readonly operationId: string;
  readonly kind: AbschlagOperationResult["kind"] | CallbackResult["kind"];
  readonly customerId: string;
  readonly request: object;
};

/** Applies an operation at most once. Reusing its id for a different request is rejected. */
async function runOnce(pool: pg.Pool, operation: Operation, effect: (client: pg.PoolClient) => Promise<unknown>) {
  const { operationId, kind, customerId } = operation;
  const values = [operationId, kind, customerId, JSON.stringify(operation.request)];
  await inTransaction(pool, async (client) => {
    // A concurrent insert of the same id waits here until the other transaction has ended.
    const inserted = await client.query(
      "INSERT INTO operations (operation_id, kind, customer_id, request) VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (operation_id) DO NOTHING",
      values,
    );
    if (inserted.rowCount === 1) {
      await effect(client);
      return;
    }
    const same = await client.query(
      "SELECT 1 FROM operations WHERE operation_id = $1 AND kind = $2 AND customer_id = $3 AND request = $4::jsonb",
      values,
    );
    if (same.rowCount !== 1) throw new IdempotencyConflictError();
  });
}

async function readOperation(pool: pg.Pool, operationId: string) {
  const { rows } = await pool.query<{ kind: Operation["kind"]; customer_id: string; request: Record<string, unknown> }>(
    "SELECT kind, customer_id, request FROM operations WHERE operation_id = $1",
    [operationId],
  );
  return rows[0];
}

export function createPgAbschlagService(pool: pg.Pool): AbschlagService {
  return {
    async changeAbschlag({ operationId, customerId, requestedAmount }) {
      await runOnce(
        pool,
        { operationId, kind: "change_scheduled", customerId, request: { requestedAmount } },
        (client) =>
          client.query(
            `INSERT INTO scheduled_changes (customer_id, amount, operation_id) VALUES ($1, $2, $3)
             ON CONFLICT (customer_id) DO UPDATE
               SET amount = EXCLUDED.amount, operation_id = EXCLUDED.operation_id, updated_at = now()`,
            [customerId, requestedAmount, operationId],
          ),
      );
      return { kind: "change_scheduled", operationId, customerId, newAmount: requestedAmount };
    },

    async requestEmployeeCallback({ operationId, customerId, requestedAmount }) {
      await runOnce(
        pool,
        { operationId, kind: "employee_callback", customerId, request: { requestedAmount } },
        (client) =>
          client.query(
            "INSERT INTO callbacks (operation_id, customer_id, kind, requested_amount) VALUES ($1, $2, 'employee', $3)",
            [operationId, customerId, requestedAmount],
          ),
      );
      return { kind: "employee_callback", operationId, customerId, requestedAmount };
    },

    async getScheduledAbschlag(customerId) {
      const { rows } = await pool.query<{ amount: string }>(
        "SELECT amount FROM scheduled_changes WHERE customer_id = $1",
        [customerId],
      );
      return rows[0] === undefined ? null : Number(rows[0].amount);
    },

    async findOperation(operationId) {
      const row = await readOperation(pool, operationId);
      if (row === undefined || row.kind === "callback_scheduled") return null;
      const customerId = row.customer_id;
      const requestedAmount = Number(row.request.requestedAmount);
      return row.kind === "change_scheduled"
        ? { kind: row.kind, operationId, customerId, newAmount: requestedAmount }
        : { kind: row.kind, operationId, customerId, requestedAmount };
    },
  };
}

export function createPgCallbackService(pool: pg.Pool): CallbackService {
  return {
    async scheduleCallback({ operationId, customerId, topic, window }) {
      await runOnce(
        pool,
        { operationId, kind: "callback_scheduled", customerId, request: { topic, window } },
        (client) =>
          client.query(
            "INSERT INTO callbacks (operation_id, customer_id, kind, topic, time_window) VALUES ($1, $2, 'scheduled', $3, $4)",
            [operationId, customerId, topic, window],
          ),
      );
      return { kind: "callback_scheduled", operationId, customerId, topic, window };
    },

    async findOperation(operationId) {
      const row = await readOperation(pool, operationId);
      if (row?.kind !== "callback_scheduled") return null;
      const { topic, window } = row.request as { topic: CallbackTopic; window: CallbackWindow };
      return { kind: row.kind, operationId, customerId: row.customer_id, topic, window };
    },
  };
}
