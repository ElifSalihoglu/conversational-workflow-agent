import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { authenticateCustomer, findCustomerById } from "./customers";

describe("authenticateCustomer", () => {
  it("returns the customer for correct Kundennummer and PLZ", () => {
    assert.deepEqual(authenticateCustomer("48213", "50667"), {
      kundennummer: "48213",
      plz: "50667",
      abschlag: 80,
    });
    assert.equal(authenticateCustomer("73904", "70173")?.kundennummer, "73904");
  });

  it("returns null for correct Kundennummer and wrong PLZ", () => {
    assert.equal(authenticateCustomer("48213", "99999"), null);
  });

  it("returns null for wrong Kundennummer and correct PLZ", () => {
    assert.equal(authenticateCustomer("99999", "50667"), null);
  });

  it("returns null for an unknown customer", () => {
    assert.equal(authenticateCustomer("12345", "54321"), null);
  });

  it("does not accept the PLZ of a different customer", () => {
    assert.equal(authenticateCustomer("48213", "70173"), null);
  });

  it("requires an exact match without normalisation", () => {
    assert.equal(authenticateCustomer(" 48213", "50667"), null);
    assert.equal(authenticateCustomer("48213", "50667 "), null);
  });
});

describe("findCustomerById", () => {
  it("finds a customer by Kundennummer and returns null for unknown ids", () => {
    assert.equal(findCustomerById("73904")?.abschlag, 120);
    assert.equal(findCustomerById("99999"), null);
  });
});
