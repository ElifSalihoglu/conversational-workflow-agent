/*
 * Deterministic small talk. A message is small talk only if the WHOLE
 * normalized message is one of the phrases below, so mixed messages
 * ("Hallo, auf 90 Euro ändern") are never consumed here and keep their
 * business information. No LLM is involved.
 */

import type { SmallTalkCategory } from "../contract/chatApi";

const PHRASES: Readonly<Record<SmallTalkCategory, readonly string[]>> = {
  GREETING: ["hi", "hallo", "hey", "moin", "guten morgen", "guten tag", "guten abend"],
  THANKS: ["danke", "danke schön", "dankeschön", "vielen dank"],
  FAREWELL: ["tschüss", "tschuess", "auf wiedersehen", "bis bald"],
};

// The record above is exhaustive over SmallTalkCategory, so its keys are the categories.
const CATEGORIES = Object.keys(PHRASES) as SmallTalkCategory[];

/** Replies when no workflow is active. */
export const SMALL_TALK_REPLIES: Readonly<Record<SmallTalkCategory, string>> = {
  GREETING: "Hallo! Wie kann ich Ihnen helfen?",
  THANKS: "Gerne!",
  FAREWELL: "Auf Wiedersehen!",
};

/**
 * Short acknowledgements during an active workflow; the workflow's prompt
 * for the missing information follows. A farewell does not cancel the
 * workflow, so it points to the explicit cancel word instead.
 */
export const SMALL_TALK_WORKFLOW_ACKNOWLEDGEMENTS: Readonly<Record<SmallTalkCategory, string>> = {
  GREETING: "Hallo!",
  THANKS: "Gerne!",
  FAREWELL: "Wenn Sie die Änderung abbrechen möchten, schreiben Sie bitte „abbrechen“.",
};

/** Conservative normalization: trim, lowercase, collapse spaces, drop trailing punctuation. */
function normalize(message: string): string {
  return message
    .trim()
    .toLocaleLowerCase("de-DE")
    .replace(/\s+/g, " ")
    .replace(/[\s.!?,;:]+$/u, "");
}

const LOOKUP = new Map<string, SmallTalkCategory>(
  CATEGORIES.flatMap((category) => PHRASES[category].map((phrase) => [phrase, category] as const)),
);

/** The category if the whole message is a supported small-talk phrase, else null. */
export function detectSmallTalk(message: string): SmallTalkCategory | null {
  return LOOKUP.get(normalize(message)) ?? null;
}
