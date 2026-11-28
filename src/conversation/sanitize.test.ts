import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appendGeneralExchange, MAX_CHAT_CONTEXT_MESSAGES } from "./history";
import { REDACTED, sanitizeForGeneration } from "./sanitize";

describe("sanitizeForGeneration: meaningful numbers survive", () => {
  for (const text of [
    "Eine Anlage mit 400 Watt erzeugt im Jahr 2024 etwa 380 kWh.",
    "Am 12.05.2024 kostete sie 3000 Euro, also 3.000 € oder 10.000 Wh.",
    "Eine 10000 Watt Anlage braucht 25 m² und wiegt 12500 kg.",
    "Wie viel ist 1950 + 25,5?",
    "Version 3.14 hat 99 Prozent erreicht.",
  ]) {
    it(`keeps: ${text}`, () => {
      assert.deepEqual(sanitizeForGeneration(text), { text, redactions: 0 });
    });
  }
});

describe("sanitizeForGeneration: identifiers are redacted by context", () => {
  for (const [text, forbidden] of [
    ["Meine Kundennummer ist 48213, aber erkläre Solar.", "48213"],
    ["PLZ: 50667 und Kunde 123456", "50667"],
    ["Postleitzahl 01067", "01067"],
    ["Customer number 7788991", "7788991"],
    ["IBAN DE89 3704 0044 0532 0130 00 bitte", "3704"],
    ["Mail an max.muster@example.com bitte", "max.muster"],
    ["Passwort: hunter2 ok?", "hunter2"],
    ["Ich wohne in 50667 Köln", "50667"],
    ["Meine Nummer 123456789", "123456789"],
  ] as const) {
    it(`redacts ${forbidden}`, () => {
      const result = sanitizeForGeneration(text);
      assert.ok(!result.text.includes(forbidden), result.text);
      assert.ok(result.text.includes(REDACTED));
      assert.ok(result.redactions >= 1);
    });
  }

  it("is idempotent", () => {
    const once = sanitizeForGeneration("Kundennummer 48213, PLZ 50667, 400 Watt").text;
    assert.deepEqual(sanitizeForGeneration(once), { text: once, redactions: 0 });
  });
});

describe("appendGeneralExchange", () => {
  it("redacts both roles but keeps quantities and years", () => {
    const context = appendGeneralExchange([], "Kundennummer 48213: was leistet 400 Watt 2024?", "400 Watt in 2024 sind 0,4 kW. Ihre PLZ 50667 brauche ich nicht.");
    assert.equal(context.length, 2);
    const joined = JSON.stringify(context);
    assert.ok(!joined.includes("48213") && !joined.includes("50667"));
    assert.ok(joined.includes("400 Watt") && joined.includes("2024"));
  });

  it(`is bounded to ${MAX_CHAT_CONTEXT_MESSAGES} messages`, () => {
    let context = appendGeneralExchange([], "a", "b");
    for (let i = 0; i < 5; i++) context = appendGeneralExchange(context, `q${i}`, `a${i}`);
    assert.equal(context.length, MAX_CHAT_CONTEXT_MESSAGES);
    assert.equal(context.at(-1)?.content, "a4");
  });
});

describe("sanitizeForGeneration: known workflow credentials", () => {
  it("removes every unlabelled occurrence of a known value, as a whole token only", () => {
    const result = sanitizeForGeneration("Wie viel Strom machen 48213 Panels? Und 482130 Watt, 148213 Stück.", ["48213"]);
    assert.ok(!/(?<!\d)48213(?!\d)/.test(result.text), result.text);
    assert.ok(result.text.includes("482130") && result.text.includes("148213"), "other numbers are untouched");
    assert.equal(result.redactions >= 1, true);
  });

  it("removes several known values, including regex-special ones, and keeps meaningful numbers", () => {
    const result = sanitizeForGeneration("Panels: 50667, Kunde 48213, 400 Watt im Jahr 2024 a.b+c", ["48213", "50667", "a.b+c"]);
    assert.ok(!result.text.includes("50667") && !result.text.includes("48213") && !result.text.includes("a.b+c"));
    assert.ok(result.text.includes("400 Watt") && result.text.includes("2024"));
  });

  it("appendGeneralExchange removes known values from both sides", () => {
    const context = appendGeneralExchange([], "Was ist 48213 mal 2?", "48213 mal 2 sind 96426.", ["48213"]);
    assert.ok(!JSON.stringify(context).includes("48213"));
  });
});
