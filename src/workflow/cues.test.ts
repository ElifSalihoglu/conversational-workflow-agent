import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isCancelRequest } from "./cues";

describe("isCancelRequest", () => {
  it("recognises explicit cancel words only", () => {
    assert.ok(isCancelRequest("abbrechen"));
    assert.ok(isCancelRequest(" Stopp! "));
    assert.ok(!isCancelRequest("nicht abbrechen, weiter"));
  });
});
