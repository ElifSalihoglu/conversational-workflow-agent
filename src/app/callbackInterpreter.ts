import { CALLBACK_TOPICS, CALLBACK_WINDOWS } from "../domain/callback";
import type { InterpreterSpec } from "../workflow/types";

/**
 * The callback workflow's part of the shared interpreter: its prompt sections
 * and the fields of the strict output schema. Topic and window are enums, so
 * the model can only propose listed values; the workflow still verifies them
 * against the message text.
 */
export const callbackInterpreterSpec: InterpreterSpec = {
  situation:
    "The customer is in the middle of arranging a callback from the provider. The application asked for the value in context.awaiting (null: all information is complete, but the customer asked to wait before executing).",
  slotValues: [
    "- SLOT_VALUES: the message states the callback topic, the preferred time window, the Kundennummer and/or the PLZ.",
    "  This includes correcting a value (e.g. 'doch lieber nachmittags').",
  ],
  cancel: "the customer no longer wants a callback.",
  fieldNotes: [
    "- topic: the topic of the callback if the current message names it. Null if it names none or when unsure.",
    "- window: the preferred time window of the callback if the current message names it. Null if it names none or when unsure.",
    "- kundennummer, plz: digits exactly as written in the current message, otherwise null.",
  ],
  fields: {
    topic: { kind: "enum", values: CALLBACK_TOPICS },
    window: { kind: "enum", values: CALLBACK_WINDOWS },
    kundennummer: { kind: "string" },
    plz: { kind: "string" },
  },
  toCandidates: ({ topic, window, kundennummer, plz }) => ({
    ...(typeof topic === "string" ? { topic } : {}),
    ...(typeof window === "string" ? { window } : {}),
    ...(typeof kundennummer === "string" ? { kundennummer } : {}),
    ...(typeof plz === "string" ? { plz } : {}),
  }),
};
