import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CUSTOMERS, findCustomerById } from "../data/customers";
import { executeAbschlagChange, executeAuthenticatedAbschlagChange } from "./abschlagChange";
import { createInMemoryAbschlagService, IdempotencyConflictError } from "./abschlagService";

/*
 * Business operation tests. No LLM, API key, prompt or conversation state:
 * only customer data, the ±30% rule and the in-memory service.
 */

const CREDENTIALS = {
  "48213": { kundennummer: "48213", plz: "50667" },
  "73904": { kundennummer: "73904", plz: "70173" },
} as const;

const snapshotCustomers = () => structuredClone(CUSTOMERS);

describe("executeAbschlagChange: authentication", () => {
  it("valid credentials and an allowed amount schedule the change", async () => {
    const service = createInMemoryAbschlagService();
    const outcome = await executeAbschlagChange(
      { ...CREDENTIALS["48213"], requestedAmount: 90, operationId: "op-1" },
      service,
    );
    assert.deepEqual(outcome, {
      kind: "change_scheduled",
      operationId: "op-1",
      customerId: "48213",
      currentAmount: 80,
      scheduledAmount: 90,
    });
  });

  for (const [name, kundennummer, plz] of [
    ["wrong PLZ", "48213", "99999"],
    ["wrong Kundennummer", "99999", "50667"],
    ["PLZ of another customer", "48213", "70173"],
    ["unknown customer", "12345", "54321"],
  ] as const) {
    it(`${name}: authentication_failed, no effect, no customer data`, async () => {
      const service = createInMemoryAbschlagService();
      const before = snapshotCustomers();
      // An allowed, an out-of-range and an invalid amount all fail the same way.
      for (const requestedAmount of [90, 500, Number.NaN]) {
        const outcome = await executeAbschlagChange(
          { kundennummer, plz, requestedAmount, operationId: `op-${requestedAmount}` },
          service,
        );
        assert.deepEqual(outcome, { kind: "authentication_failed" });
      }
      assert.equal(service.appliedEffects.length, 0);
      assert.equal(service.scheduledAbschlag.size, 0);
      assert.deepEqual(CUSTOMERS, before);
    });
  }
});

describe("executeAbschlagChange: ±30% decision per customer", () => {
  const cases = [
    ["48213", 90, "change_scheduled"],
    ["48213", 56, "change_scheduled"],
    ["48213", 104, "change_scheduled"],
    ["48213", 55.99, "employee_callback"],
    ["48213", 104.01, "employee_callback"],
    ["73904", 140, "change_scheduled"],
    ["73904", 84, "change_scheduled"],
    ["73904", 156, "change_scheduled"],
    ["73904", 83.99, "employee_callback"],
    ["73904", 156.01, "employee_callback"],
  ] as const;

  for (const [customerId, requestedAmount, expected] of cases) {
    const currentAmount = customerId === "48213" ? 80 : 120;
    it(`${customerId}: ${currentAmount} → ${requestedAmount} is ${expected}`, async () => {
      const service = createInMemoryAbschlagService();
      const before = snapshotCustomers();
      const outcome = await executeAbschlagChange(
        { ...CREDENTIALS[customerId], requestedAmount, operationId: "op" },
        service,
      );

      assert.equal(outcome.kind, expected);
      assert.equal(service.appliedEffects.length, 1, "exactly one effect");
      assert.deepEqual(CUSTOMERS, before, "customer data is never mutated");

      if (expected === "change_scheduled") {
        assert.deepEqual(outcome, {
          kind: "change_scheduled",
          operationId: "op",
          customerId,
          currentAmount,
          scheduledAmount: requestedAmount,
        });
        assert.equal(await service.getScheduledAbschlag(customerId), requestedAmount);
      } else {
        assert.deepEqual(outcome, {
          kind: "employee_callback",
          operationId: "op",
          customerId,
          currentAmount,
          requestedAmount,
        });
        assert.equal(await service.getScheduledAbschlag(customerId), null, "nothing scheduled");
      }
    });
  }
});

describe("executeAbschlagChange: state after a change", () => {
  it("80 → 90: current stays 80, 90 is scheduled, the next operation sees both", async () => {
    const service = createInMemoryAbschlagService();
    await executeAbschlagChange({ ...CREDENTIALS["48213"], requestedAmount: 90, operationId: "op-1" }, service);

    assert.equal(findCustomerById("48213")?.abschlag, 80, "current Abschlag unchanged until next month");
    assert.equal(await service.getScheduledAbschlag("48213"), 90);

    const next = await executeAbschlagChange(
      { ...CREDENTIALS["48213"], requestedAmount: 104, operationId: "op-2" },
      service,
    );
    assert.equal(next.kind, "change_scheduled");
    assert.equal(next.kind === "change_scheduled" && next.currentAmount, 80);
    assert.equal(await service.getScheduledAbschlag("48213"), 104, "latest schedule replaces the earlier one");
  });

  it("the ±30% rule uses the current amount, not a pending one (no ratcheting)", async () => {
    const service = createInMemoryAbschlagService();
    await executeAbschlagChange({ ...CREDENTIALS["48213"], requestedAmount: 104, operationId: "op-1" }, service);
    // 130 is within 30% of the pending 104, but not of the current 80.
    const outcome = await executeAbschlagChange(
      { ...CREDENTIALS["48213"], requestedAmount: 130, operationId: "op-2" },
      service,
    );
    assert.equal(outcome.kind, "employee_callback");
    assert.equal(await service.getScheduledAbschlag("48213"), 104, "pending change untouched by the callback");
  });

  it("requesting the current amount is a no-op when nothing is pending", async () => {
    const service = createInMemoryAbschlagService();
    const outcome = await executeAbschlagChange(
      { ...CREDENTIALS["48213"], requestedAmount: 80, operationId: "op-1" },
      service,
    );
    assert.deepEqual(outcome, { kind: "no_change", customerId: "48213", currentAmount: 80 });
    assert.equal(service.appliedEffects.length, 0);
  });

  it("requesting the current amount while a change is pending schedules the change back", async () => {
    const service = createInMemoryAbschlagService();
    await executeAbschlagChange({ ...CREDENTIALS["48213"], requestedAmount: 90, operationId: "op-1" }, service);
    const outcome = await executeAbschlagChange(
      { ...CREDENTIALS["48213"], requestedAmount: 80, operationId: "op-2" },
      service,
    );
    assert.equal(outcome.kind, "change_scheduled");
    assert.equal(await service.getScheduledAbschlag("48213"), 80, "the pending 90 € no longer applies");
  });
});

describe("executeAbschlagChange: idempotency", () => {
  it("same operationId twice: one effect, same outcome", async () => {
    const service = createInMemoryAbschlagService();
    const request = { ...CREDENTIALS["48213"], requestedAmount: 90, operationId: "op-1" };
    const first = await executeAbschlagChange(request, service);
    const retry = await executeAbschlagChange(request, service);
    assert.deepEqual(retry, first);
    assert.equal(service.appliedEffects.length, 1);
  });

  it("same operationId twice for a callback: one callback", async () => {
    const service = createInMemoryAbschlagService();
    const request = { ...CREDENTIALS["48213"], requestedAmount: 200, operationId: "op-cb" };
    await executeAbschlagChange(request, service);
    await executeAbschlagChange(request, service);
    assert.equal(service.appliedEffects.length, 1);
  });

  it("retry after the effect succeeded but the response was lost has no second effect", async () => {
    const service = createInMemoryAbschlagService();
    const request = { ...CREDENTIALS["73904"], requestedAmount: 140, operationId: "op-lost" };
    await executeAbschlagChange(request, service); // response "lost"
    const retry = await executeAbschlagChange(request, service);
    assert.equal(retry.kind, "change_scheduled");
    assert.equal(service.appliedEffects.length, 1);
  });

  it("different operationIds are distinct operations", async () => {
    const service = createInMemoryAbschlagService();
    await executeAbschlagChange({ ...CREDENTIALS["48213"], requestedAmount: 90, operationId: "op-1" }, service);
    await executeAbschlagChange({ ...CREDENTIALS["48213"], requestedAmount: 90, operationId: "op-2" }, service);
    assert.equal(service.appliedEffects.length, 2);
  });

  it("reusing an operationId for a different amount is rejected without a second effect", async () => {
    const service = createInMemoryAbschlagService();
    await executeAbschlagChange({ ...CREDENTIALS["48213"], requestedAmount: 90, operationId: "op-1" }, service);
    await assert.rejects(
      executeAbschlagChange({ ...CREDENTIALS["48213"], requestedAmount: 95, operationId: "op-1" }, service),
      IdempotencyConflictError,
    );
    assert.equal(service.appliedEffects.length, 1);
    assert.equal(await service.getScheduledAbschlag("48213"), 90);
  });
});

describe("executeAbschlagChange: customer isolation", () => {
  it("changing 48213 does not affect 73904", async () => {
    const service = createInMemoryAbschlagService();
    await executeAbschlagChange({ ...CREDENTIALS["48213"], requestedAmount: 104, operationId: "op-1" }, service);

    assert.equal(await service.getScheduledAbschlag("73904"), null);
    assert.equal(findCustomerById("73904")?.abschlag, 120);
    // 73904 is still evaluated against its own 120 €: 156 allowed, 157 not.
    const allowed = await executeAbschlagChange(
      { ...CREDENTIALS["73904"], requestedAmount: 156, operationId: "op-2" },
      service,
    );
    assert.equal(allowed.kind, "change_scheduled");
    assert.equal(await service.getScheduledAbschlag("48213"), 104);
  });
});

describe("executeAbschlagChange: invalid numeric input", () => {
  for (const requestedAmount of [Number.NaN, Number.POSITIVE_INFINITY, -80, 0, 55.999, 10_000.01]) {
    it(`${requestedAmount}: invalid_amount after authentication, no effect`, async () => {
      const service = createInMemoryAbschlagService();
      const outcome = await executeAbschlagChange(
        { ...CREDENTIALS["48213"], requestedAmount, operationId: "op" },
        service,
      );
      assert.deepEqual(outcome, { kind: "invalid_amount" });
      assert.equal(service.appliedEffects.length, 0);
    });
  }
});

describe("executeAuthenticatedAbschlagChange", () => {
  it("fails loudly for a customer id that does not exist", async () => {
    await assert.rejects(
      executeAuthenticatedAbschlagChange(
        { customerId: "99999", requestedAmount: 90, operationId: "op" },
        createInMemoryAbschlagService(),
      ),
      /no longer exists/,
    );
  });
});
