import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executionCue, isCancelRequest } from "./cues";

describe("isCancelRequest", () => {
  it("recognises explicit cancel words only", () => {
    assert.ok(isCancelRequest("abbrechen"));
    assert.ok(isCancelRequest(" Stopp! "));
    assert.ok(!isCancelRequest("nicht abbrechen, weiter"));
  });
});

describe("executionCue", () => {
  for (const [text, expected] of [
    ["Meine PLZ ist 50667, aber bitte noch nichts ändern.", "defer"],
    ["Bitte noch warten.", "defer"],
    ["Warten Sie bitte noch kurz", "defer"],
    ["Bitte noch nicht ändern", "defer"],
    ["Das machen wir erst später", "defer"],
    ["Jetzt bitte noch nicht ändern.", "defer"],
    ["Nicht jetzt", "defer"],
    ["Okay, jetzt ändern.", "proceed"],
    ["Ja, bitte ändern", "proceed"],
    ["Jetzt können Sie es ausführen.", "proceed"],
    ["Bitte jetzt durchführen!", "proceed"],
    ["fortfahren", "proceed"],
    ["Meine PLZ ist 50667", null],
    ["Wie wird der Abschlag berechnet?", null],
    ["Okay", null],
    ["Ich möchte die Änderung doch nicht.", null],
    ["Ich möchte nichts ändern", null],
  ] as const) {
    it(`"${text}" → ${expected}`, () => {
      assert.equal(executionCue(text), expected);
    });
  }
});
