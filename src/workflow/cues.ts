/*
 * Deterministic cues shared by every workflow: cancellation and execution
 * permission. Only these functions (never the LLM) can end a workflow or put
 * it on hold and release it.
 */

// Whole message only; anything longer ("Ach egal, doch 95 Euro") is not a cancellation.
const CANCEL_PATTERN = /^\s*(?:bitte\s+)?(?:abbrechen|abbruch|stopp?|cancel|vergiss es|vergessen sie es)(?:\s+bitte)?\s*[.!]?\s*$/i;

export function isCancelRequest(text: string): boolean {
  return CANCEL_PATTERN.test(text);
}

// "noch nichts ändern", "bitte noch warten", "erst später": the customer asks not to execute yet.
const DEFER_PATTERN =
  /\b(?:noch\s+nichts?\s+(?:ändern|machen|unternehmen|speichern|ausführen|umsetzen)|noch\s+nicht\s+(?:ändern|ausführen|durchführen|umsetzen|speichern|abschicken)|(?:bitte\s+)?noch\s+warten|warten\s+sie\s+(?:bitte\s+)?(?:noch|mal|kurz)|warte\s+(?:noch|mal|kurz)|erst\s+(?:mal\s+)?später|später\s+(?:ändern|ausführen|entscheiden)|nicht\s+sofort|nicht\s+jetzt)(?![\p{L}])/iu;

// Explicit go-ahead: "Okay, jetzt ändern.", "Ja, bitte ändern", "Jetzt können Sie es ausführen".
const PROCEED_SHORT =
  /^\s*(?:(?:ok(?:ay)?|ja|gut|alles klar)[\s,.!]*)?(?:bitte\s+)?(?:jetzt\s+|nun\s+)?(?:bitte\s+)?(?:ändern|ausführen|durchführen|umsetzen|fortfahren|weitermachen)(?:\s+bitte)?\s*[.!]?\s*$/iu;
const PROCEED_NOW = /\b(?:jetzt|nun)\b[^.!?]*\b(?:ändern|ausführen|durchführen|umsetzen|fortfahren)(?![\p{L}])/iu;
const NEGATION = /\b(?:nicht|nichts|kein|keine)\b/i;

/**
 * Deterministic execution-permission cue in a message. `defer` wins over
 * `proceed`, and a negated message is never a go-ahead. Only this function
 * (never the LLM) can put a workflow on hold or release it.
 */
export function executionCue(text: string): "defer" | "proceed" | null {
  if (DEFER_PATTERN.test(text)) return "defer";
  if (!NEGATION.test(text) && (PROCEED_SHORT.test(text) || PROCEED_NOW.test(text))) return "proceed";
  return null;
}
