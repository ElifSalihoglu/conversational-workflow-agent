import type { InterpreterSpec } from "../workflow/types";

/**
 * The Abschlag workflow's part of the shared interpreter: the prompt sections
 * and the fields of the strict output schema. The wire names (`requestedAmount`,
 * `kundennummer`, `plz`) are what the model sees; `toCandidates` maps them to the
 * workflow's slot names.
 */
export const abschlagInterpreterSpec: InterpreterSpec = {
  situation:
    "The customer is in the middle of changing their monthly Abschlag. The application asked for the value in context.awaiting (null: all information is complete, but the customer asked to wait before executing).",
  slotValues: [
    "- SLOT_VALUES: the message states the new monthly target amount, the Kundennummer and/or the PLZ.",
    "  This includes correcting the requested amount (e.g. 'doch lieber 95 Euro').",
  ],
  cancel: "the customer no longer wants to change the Abschlag.",
  fieldNotes: [
    "- requestedAmount: an absolute monthly amount in euros written as a number in the current message. Null for relative changes ('um 10 Euro'), vague amounts, or when unsure.",
    "- kundennummer, plz: digits exactly as written in the current message, otherwise null.",
  ],
  fields: {
    requestedAmount: { kind: "number" },
    kundennummer: { kind: "string" },
    plz: { kind: "string" },
  },
  toCandidates: ({ requestedAmount, kundennummer, plz }) => ({
    ...(typeof requestedAmount === "number" ? { amount: requestedAmount } : {}),
    ...(typeof kundennummer === "string" ? { kundennummer } : {}),
    ...(typeof plz === "string" ? { plz } : {}),
  }),
};
