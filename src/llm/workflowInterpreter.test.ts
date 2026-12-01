import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { zodTextFormat } from "openai/helpers/zod";
import type { InterpreterSpec } from "../workflow/types";
import {
  buildInstructions,
  buildInterpreterSchema,
  toWorkflowInterpretation,
  type InterpreterOutput,
} from "./workflowInterpreter";

// The Abschlag spec's request and result are covered by the existing interpreter tests.
// This file covers what only a second, different spec exercises: enum fields and workflow-owned prompt sections.

const spec: InterpreterSpec = {
  situation: "The customer is booking a slot.",
  slotValues: ["- SLOT_VALUES: the message names a slot and/or a count."],
  cancel: "the customer no longer wants the slot.",
  fieldNotes: ["- slot: morning or afternoon.", "- count: a whole number."],
  fields: {
    slot: { kind: "enum", values: ["morning", "afternoon"] },
    count: { kind: "number" },
  },
  toCandidates: ({ slot, count }) => ({ ...(slot === undefined ? {} : { window: slot }), ...(count === undefined ? {} : { count }) }),
};

const output = (extra: Record<string, unknown>): InterpreterOutput => ({
  kind: "SLOT_VALUES",
  faqId: null,
  slot: null,
  count: null,
  ...extra,
});

describe("workflow interpreter built from a spec", () => {
  it("builds a strict schema with the workflow's fields after kind and faqId, enums included", () => {
    const { schema } = zodTextFormat(buildInterpreterSchema(spec), "workflow_interpretation");
    const properties = schema.properties as Record<string, unknown>;
    assert.deepEqual(Object.keys(properties), ["kind", "faqId", "slot", "count"]);
    assert.deepEqual(schema.required, ["kind", "faqId", "slot", "count"]);
    assert.equal(schema.additionalProperties, false);
    assert.match(JSON.stringify(properties.slot), /"enum":\["morning","afternoon"\]/);
    assert.match(JSON.stringify(properties.slot), /"type":"null"/);
  });

  it("puts the workflow's sections into the shared prompt", () => {
    const instructions = buildInstructions(spec);
    for (const line of [spec.situation, ...spec.slotValues, `- CANCEL: ${spec.cancel}`, ...spec.fieldNotes]) {
      assert.ok(instructions.includes(line), line);
    }
  });

  it("maps only the declared fields and values of the declared kind, and falls back to UNCLEAR", () => {
    assert.deepEqual(toWorkflowInterpretation(output({ slot: "morning", count: 2 }), spec), {
      kind: "SLOT_VALUES",
      values: { window: "morning", count: 2 },
    });
    // A field of another workflow, or a value of the wrong type, is ignored.
    assert.deepEqual(toWorkflowInterpretation(output({ slot: "morning", plz: "50667", count: "2" }), spec), {
      kind: "SLOT_VALUES",
      values: { window: "morning" },
    });
    assert.deepEqual(toWorkflowInterpretation(output({ plz: "50667" }), spec), { kind: "UNCLEAR" });
  });
});
