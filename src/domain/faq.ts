/**
 * Stable internal identifiers for the approved FAQ topics.
 * These IDs are part of the internal contract and must not change
 * when the wording of a question or answer changes.
 */
export const FAQ_IDS = [
  "abschlag-effective-date",
  "abschlag-calculation",
  "abschlag-change-frequency",
] as const;

export type FaqId = (typeof FAQ_IDS)[number];

/**
 * Marker for messages that no supported FAQ entry answers. Used as the
 * expected label in the FAQ evaluation (eval/). Deliberately not part of
 * FaqId: it has no entry in the FAQ catalog.
 */
export const NOT_FAQ = "NOT_FAQ";

export type FaqClassification = FaqId | typeof NOT_FAQ;

export type FaqEntry = {
  readonly id: FaqId;
  /** Human-readable description of the topic (not used as an answer). */
  readonly question: string;
  /** Approved answer text. This is the only source of truth for the FAQ. */
  readonly answer: string;
};

/**
 * The full FAQ, keyed by ID. The mapped type ensures that every FaqId
 * has exactly one entry and that each entry's `id` matches its key.
 */
export type FaqCatalog = {
  readonly [K in FaqId]: FaqEntry & { readonly id: K };
};
