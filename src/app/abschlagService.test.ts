import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createInMemoryAbschlagService, IdempotencyConflictError } from "./abschlagService";

describe("AbschlagService idempotency", () => {
  it("applies a change once per operationId and returns the stored result on retry", async () => {
    const service = createInMemoryAbschlagService();
    const input = { customerId: "48213", requestedAmount: 90, operationId: "op-789" };

    const first = await service.changeAbschlag(input);
    const retry = await service.changeAbschlag(input);

    assert.deepEqual(retry, first);
    assert.equal(service.appliedEffects.length, 1);
    assert.equal(service.scheduledAbschlag.get("48213"), 90);
  });

  it("applies different operations separately", async () => {
    const service = createInMemoryAbschlagService();
    await service.changeAbschlag({ customerId: "48213", requestedAmount: 90, operationId: "op-1" });
    await service.changeAbschlag({ customerId: "48213", requestedAmount: 95, operationId: "op-2" });
    assert.equal(service.appliedEffects.length, 2);
    assert.equal(service.scheduledAbschlag.get("48213"), 95);
  });

  it("rejects reusing an operationId for a different request", async () => {
    const service = createInMemoryAbschlagService();
    await service.changeAbschlag({ customerId: "48213", requestedAmount: 90, operationId: "op-1" });
    await assert.rejects(
      service.changeAbschlag({ customerId: "48213", requestedAmount: 99, operationId: "op-1" }),
      IdempotencyConflictError,
    );
    await assert.rejects(
      service.requestEmployeeCallback({ customerId: "48213", requestedAmount: 90, operationId: "op-1" }),
      IdempotencyConflictError,
    );
    assert.equal(service.appliedEffects.length, 1);
  });

  it("records a callback once per operationId without changing the Abschlag", async () => {
    const service = createInMemoryAbschlagService();
    const input = { customerId: "48213", requestedAmount: 200, operationId: "op-cb" };
    await service.requestEmployeeCallback(input);
    await service.requestEmployeeCallback(input);
    assert.equal(service.appliedEffects.length, 1);
    assert.equal(service.scheduledAbschlag.size, 0);
  });
});
