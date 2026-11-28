import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isAbschlagChangeAllowed,
  isSameAbschlagAmount,
  isValidAbschlagAmount,
} from "./abschlag";

describe("isAbschlagChangeAllowed", () => {
  describe("current Abschlag 80 EUR (allowed range 56–104)", () => {
    it("allows the unchanged amount", () => {
      assert.equal(isAbschlagChangeAllowed(80, 80), true);
    });
    it("allows a normal increase", () => {
      assert.equal(isAbschlagChangeAllowed(80, 95), true);
    });
    it("allows a normal decrease", () => {
      assert.equal(isAbschlagChangeAllowed(80, 65), true);
    });
    it("allows exactly +30% (104)", () => {
      assert.equal(isAbschlagChangeAllowed(80, 104), true);
    });
    it("allows exactly -30% (56)", () => {
      assert.equal(isAbschlagChangeAllowed(80, 56), true);
    });
    it("rejects just above +30% (105 and 104.01)", () => {
      assert.equal(isAbschlagChangeAllowed(80, 105), false);
      assert.equal(isAbschlagChangeAllowed(80, 104.01), false);
    });
    it("rejects just below -30% (55 and 55.99)", () => {
      assert.equal(isAbschlagChangeAllowed(80, 55), false);
      assert.equal(isAbschlagChangeAllowed(80, 55.99), false);
    });
  });

  describe("current Abschlag 120 EUR (allowed range 84–156)", () => {
    it("allows the unchanged amount", () => {
      assert.equal(isAbschlagChangeAllowed(120, 120), true);
    });
    it("allows a normal increase and decrease", () => {
      assert.equal(isAbschlagChangeAllowed(120, 140), true);
      assert.equal(isAbschlagChangeAllowed(120, 100), true);
    });
    it("allows exactly +30% (156) and -30% (84)", () => {
      assert.equal(isAbschlagChangeAllowed(120, 156), true);
      assert.equal(isAbschlagChangeAllowed(120, 84), true);
    });
    it("rejects just outside the boundaries", () => {
      assert.equal(isAbschlagChangeAllowed(120, 156.01), false);
      assert.equal(isAbschlagChangeAllowed(120, 83.99), false);
    });
  });

  it("rejects non-finite and negative amounts", () => {
    assert.equal(isAbschlagChangeAllowed(80, Number.NaN), false);
    assert.equal(isAbschlagChangeAllowed(80, Number.POSITIVE_INFINITY), false);
    assert.equal(isAbschlagChangeAllowed(80, -80), false);
  });

  it("rejects a zero requested amount", () => {
    assert.equal(isAbschlagChangeAllowed(80, 0), false);
  });

  it("never allows anything for an invalid current amount", () => {
    for (const current of [0, -80, Number.NaN, Number.POSITIVE_INFINITY]) {
      for (const requested of [0, 56, 80, -80]) {
        assert.equal(isAbschlagChangeAllowed(current, requested), false, `${current} → ${requested}`);
      }
    }
  });
});

describe("isValidAbschlagAmount", () => {
  it("accepts positive, plausible amounts in whole cents", () => {
    for (const amount of [0.01, 56, 95.5, 95.1, 104.99, 10_000]) {
      assert.equal(isValidAbschlagAmount(amount), true, String(amount));
    }
  });

  it("rejects zero, negative, implausible and sub-cent amounts", () => {
    for (const amount of [0, -1, 10_000.01, 95.555, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(isValidAbschlagAmount(amount), false, String(amount));
    }
  });
});

describe("isSameAbschlagAmount", () => {
  it("compares in whole cents", () => {
    assert.equal(isSameAbschlagAmount(80, 80), true);
    assert.equal(isSameAbschlagAmount(80, 80.0), true);
    assert.equal(isSameAbschlagAmount(0.1 + 0.2, 0.3), true, "float noise is ignored");
    assert.equal(isSameAbschlagAmount(80, 80.01), false);
  });

  it("does not change the ±30 % rule: 80 → 80 is still allowed", () => {
    assert.equal(isAbschlagChangeAllowed(80, 80), true);
  });
});
