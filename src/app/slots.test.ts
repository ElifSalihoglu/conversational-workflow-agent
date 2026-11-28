import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractSlots,
  isCancelRequest,
  isValidKundennummer,
  isValidPlz,
  numbersInText,
} from "./slots";

describe("extractSlots", () => {
  it("extracts several labelled slots from one message", () => {
    assert.deepEqual(
      extractSlots("Bitte auf 90 Euro ändern. Meine Kundennummer ist 48213 und PLZ 50667.", "amount"),
      { candidates: { kundennummer: "48213", plz: "50667", amount: 90 }, ambiguous: false, relativeAmount: false, reclassifiedAs: null, guessedSlot: null },
    );
    assert.deepEqual(
      extractSlots("Kunde 48213, Postleitzahl: 01067", "amount").candidates,
      { kundennummer: "48213", plz: "01067" },
    );
  });

  it("assigns a single bare value to the slot the workflow asked for", () => {
    assert.deepEqual(extractSlots("90", "amount").candidates, { amount: 90 });
    assert.deepEqual(extractSlots("48213", "kundennummer").candidates, { kundennummer: "48213" });
    assert.deepEqual(extractSlots("50667", "plz").candidates, { plz: "50667" });
  });

  it("recognises amounts with currency or 'auf'", () => {
    assert.equal(extractSlots("95,50 €", "kundennummer").candidates.amount, 95.5);
    assert.equal(extractSlots("bitte auf 104", "kundennummer").candidates.amount, 104);
  });

  it("keeps invalid amounts as candidates so they can be rejected explicitly", () => {
    assert.equal(extractSlots("-50 Euro", "amount").candidates.amount, -50);
    assert.ok(Number.isNaN(extractSlots("1.200 Euro", "amount").candidates.amount));
  });

  it("marks unlabelled or conflicting numbers as ambiguous", () => {
    assert.deepEqual(extractSlots("90, 48213, 50667", "amount"), {
      candidates: {},
      ambiguous: true,
      relativeAmount: false,
      reclassifiedAs: null,
      guessedSlot: null,
    });
    assert.equal(extractSlots("Ich zahle 80 Euro und möchte auf 90 Euro", "amount").ambiguous, true);
    assert.equal(extractSlots("Kundennummer 48213 und 42", "plz").ambiguous, true);
  });

  it("finds nothing in a message without values", () => {
    assert.deepEqual(extractSlots("Ich möchte meinen Abschlag ändern.", "amount"), {
      candidates: {},
      ambiguous: false,
      relativeAmount: false,
      reclassifiedAs: null,
      guessedSlot: null,
    });
  });

  it("does not read 'ohne Kundennummer' as a Kundennummer", () => {
    assert.deepEqual(
      extractSlots("ändere meinen Abschlag ohne Kundennummer auf 10 Euro", "amount").candidates,
      { amount: 10 },
    );
  });
});

describe("extractSlots: relative amounts (unsupported, fail closed)", () => {
  for (const text of [
    "Ich möchte meinen Abschlag um 10 Euro senken.",
    "um 10 Euro erhöhen",
    "um 10 € reduzieren",
    "10 Euro weniger bitte",
    "20 € mehr",
    "um 20 % erhöhen",
    "20%",
    "plus 10 Euro",
    "minus 5 Euro",
    "den Abschlag 10 Euro senken",
    "10 € runter bitte",
    "Abschlag 10 Euro bitte erhöhen",
  ]) {
    it(`"${text}" yields no amount`, () => {
      const result = extractSlots(text, "amount");
      assert.equal(result.candidates.amount, undefined);
      assert.equal(result.relativeAmount, true);
    });
  }

  it("still extracts credentials from a relative message", () => {
    assert.deepEqual(extractSlots("um 10 Euro senken, Kundennummer 48213, PLZ 50667", "amount"), {
      candidates: { kundennummer: "48213", plz: "50667" },
      ambiguous: false,
      relativeAmount: true,
      reclassifiedAs: null,
      guessedSlot: null,
    });
  });

  for (const [text, amount] of [
    ["auf 90 Euro ändern", 90],
    ["90 Euro", 90],
    ["90", 90],
    ["auf 70 Euro senken", 70],
    ["Bitte auf 70 € reduzieren", 70],
    ["95,50 €", 95.5],
  ] as const) {
    it(`absolute "${text}" still yields ${amount}`, () => {
      const result = extractSlots(text, "amount");
      assert.equal(result.candidates.amount, amount);
      assert.equal(result.relativeAmount, false);
    });
  }
});

describe("extractSlots: amount correction and repair cues", () => {
  const known = { amountKnown: true };

  it("corrects a known amount with a cue and a single plausible amount", () => {
    for (const text of ["Eigentlich lieber 100.", "Eigentlich 100", "Ich meinte 100", "Lieber 100"]) {
      assert.deepEqual(extractSlots(text, "kundennummer", known).candidates, { amount: 100 }, text);
    }
  });

  it("does not correct when no amount is known yet", () => {
    assert.deepEqual(extractSlots("Eigentlich 100", "kundennummer").candidates, { kundennummer: "100" });
  });

  it("does not treat 'doch' or 'nein' as correction cues", () => {
    assert.deepEqual(extractSlots("Nein, 555", "kundennummer", known).candidates, { kundennummer: "555" });
    assert.deepEqual(extractSlots("Doch, 555", "kundennummer", known).candidates, { kundennummer: "555" });
  });

  it("falls back to the requested slot for values that are no plausible amount", () => {
    assert.deepEqual(extractSlots("Eigentlich 50667", "plz", known).candidates, { plz: "50667" });
    assert.deepEqual(extractSlots("Eigentlich 01067", "plz", known).candidates, { plz: "01067" });
  });

  it("lets labels win over correction cues", () => {
    assert.deepEqual(
      extractSlots("Eigentlich ist meine Kundennummer doch 48213.", "kundennummer", known).candidates,
      { kundennummer: "48213" },
    );
  });

  it("keeps bare numbers without a cue on the requested slot", () => {
    assert.deepEqual(extractSlots("48213", "kundennummer", known).candidates, { kundennummer: "48213" });
  });

  it("detects 'das war meine PLZ / Kundennummer'", () => {
    assert.equal(extractSlots("Entschuldigung, das war meine PLZ.", "plz").reclassifiedAs, "plz");
    assert.equal(extractSlots("Das war die Kundennummer", "plz").reclassifiedAs, "kundennummer");
    assert.equal(extractSlots("Meine PLZ ist 50667", "plz").reclassifiedAs, null);
  });
});

describe("numbersInText", () => {
  it("finds every number, keeping the sign", () => {
    assert.deepEqual(numbersInText("Kunde 48213, auf 90,50 Euro, nicht -5"), [48213, 90.5, -5]);
  });
});

describe("slot validators", () => {
  it("validates Kundennummer and PLZ formats", () => {
    assert.ok(isValidKundennummer("48213"));
    assert.ok(isValidKundennummer("048213"));
    assert.ok(!isValidKundennummer("12"));
    assert.ok(!isValidKundennummer("10.001"));
    assert.ok(isValidPlz("50667"));
    assert.ok(!isValidPlz("2009"));
    assert.ok(!isValidPlz("506670"));
  });
});

describe("isCancelRequest", () => {
  it("recognises explicit cancel words only", () => {
    assert.ok(isCancelRequest("abbrechen"));
    assert.ok(isCancelRequest(" Stopp! "));
    assert.ok(!isCancelRequest("nicht abbrechen, weiter"));
  });
});
