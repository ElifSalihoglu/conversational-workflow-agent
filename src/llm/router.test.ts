import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toRouteDecision } from "./router";

describe("toRouteDecision", () => {
  it("keeps a FAQ decision with its id", () => {
    assert.deepEqual(
      toRouteDecision({ intent: "FAQ", faqId: "abschlag-calculation", requestedAmount: null }),
      { intent: "FAQ", faqId: "abschlag-calculation" },
    );
  });

  it("turns a FAQ intent without id into UNSUPPORTED instead of guessing", () => {
    assert.deepEqual(
      toRouteDecision({ intent: "FAQ", faqId: null, requestedAmount: null }),
      { intent: "UNSUPPORTED" },
    );
  });

  it("keeps the proposed amount for CHANGE_ABSCHLAG and drops a stray faqId", () => {
    assert.deepEqual(
      toRouteDecision({ intent: "CHANGE_ABSCHLAG", faqId: "abschlag-calculation", requestedAmount: 90 }),
      { intent: "CHANGE_ABSCHLAG", requestedAmount: 90 },
    );
  });

  it("ignores other fields for UNSUPPORTED", () => {
    assert.deepEqual(
      toRouteDecision({ intent: "UNSUPPORTED", faqId: "abschlag-calculation", requestedAmount: 90 }),
      { intent: "UNSUPPORTED" },
    );
  });
});
