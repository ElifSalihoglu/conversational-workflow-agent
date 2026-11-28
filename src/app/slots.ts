import type { WorkflowSlot } from "../conversation/state";
import { isValidAbschlagAmount } from "../domain/abschlag";

/*
 * Deterministic, state-aware slot extraction. It returns untrusted
 * candidates; validation happens separately (isValidAbschlagAmount,
 * isValidKundennummer, isValidPlz) before anything enters the state.
 */

export type SlotCandidates = {
  amount?: number;
  kundennummer?: string;
  plz?: string;
};

export type SlotExtraction = {
  readonly candidates: SlotCandidates;
  /** True if the message contains numbers that could not be assigned unambiguously. */
  readonly ambiguous: boolean;
  /**
   * True if the message expresses a relative change ("um 10 Euro senken",
   * "20 % weniger"). Relative changes are not supported: no amount candidate
   * is returned for such a message, so a delta can never become a target.
   */
  readonly relativeAmount: boolean;
  /** "das war meine PLZ/Kundennummer": the credential slot a stored value belongs to. */
  readonly reclassifiedAs: "plz" | "kundennummer" | null;
  /**
   * Set when a single number inside a longer sentence ("Ich möchte doch 100
   * zahlen") was assigned to `nextSlot` only because that slot was asked for.
   * A message that is just the value ("48213") is not a guess.
   */
  readonly guessedSlot: WorkflowSlot | null;
};

// The optional minus keeps "-50" negative (and therefore invalid) instead of 50.
const NUMBER_PATTERN = /-?\d+(?:[.,]\d+)?/g;

function toNumber(token: string): number {
  const [whole, fraction] = token.split(/[.,]/);
  // A separator followed by more than two digits ("1.200") is ambiguous.
  if (fraction !== undefined && fraction.length > 2) return Number.NaN;
  return Number(fraction === undefined ? whole : `${whole}.${fraction}`);
}

/** All numbers written in the text. */
export function numbersInText(text: string): number[] {
  return [...text.matchAll(NUMBER_PATTERN)].map(([token]) => toNumber(token));
}

/** All digit groups written in the text, as strings (leading zeros kept). */
export function digitGroupsInText(text: string): string[] {
  return text.match(/\d+/g) ?? [];
}

type Label = { readonly slot: WorkflowSlot; readonly pattern: RegExp };

// Each pattern captures the value in group 1; the `d` flag provides its position.
const LABELS: readonly Label[] = [
  // Filler words between label and value are allowed ("Kundennummer ist doch 48213").
  { slot: "kundennummer", pattern: /\bkunde(?:nnummer|nnr)?\.?(?:\s*(?:ist|lautet|doch|eigentlich|aber|:|-))*\s*(\d+)/dgi },
  { slot: "plz", pattern: /\b(?:plz|postleitzahl)\.?(?:\s*(?:ist|lautet|doch|eigentlich|aber|:|-))*\s*(\d+)/dgi },
  { slot: "amount", pattern: /(-?\d+(?:[.,]\d+)?)\s*(?:€|euro\b|eur\b)/dgi },
  { slot: "amount", pattern: /\bauf\s+(-?\d+(?:[.,]\d+)?)/dgi },
];

// Relative amount phrases (fail closed). Group 1 is the number, so it is
// never re-used as an absolute amount. Not a full German grammar: obvious
// forms only; anything unrecognised still has to pass the absolute patterns.
const RELATIVE_AMOUNT_PATTERNS: readonly RegExp[] = [
  /\bum\s+(-?\d+(?:[.,]\d+)?)/dgi, // "um 10 Euro senken", "um 20 % erhöhen"
  /(-?\d+(?:[.,]\d+)?)\s*(?:€|euro\b|eur\b|%|prozent\b)?\s*(?:mehr|weniger|höher|niedriger|günstiger|teurer|billiger)(?![\p{L}])/dgiu,
  /\b(?:plus|minus)\s*(-?\d+(?:[.,]\d+)?)/dgi, // "plus 10 Euro"
  // "10 Euro senken", "10 € runter" – but not "auf 70 Euro senken" (absolute target).
  /(?<!\bauf\s{1,3})(?<![\d.,])(-?\d+(?:[.,]\d+)?)\s*(?:€|euro\b|eur\b)\s*(?:\p{L}+\s+){0,2}(?:senken|erhöhen|reduzieren|verringern|anheben|runter|rauf|hoch|herunter|herauf)(?![\p{L}])/dgiu,
  /(-?\d+(?:[.,]\d+)?)\s*(?:%|prozent\b)/dgi, // percentages are never a target amount
];

// Amount-correction cues. Deliberately narrow: "doch" and "nein" are too
// common as filler words. Labelled values always win over a cue.
const AMOUNT_CORRECTION_CUE = /\b(?:eigentlich|lieber|ich meinte)\b/i;

/** A bare token that can plausibly be an amount (no leading zero like a PLZ "01067"). */
const isPlausibleAmount = (token: string): boolean =>
  !/^0\d/.test(token) && isValidAbschlagAmount(toNumber(token));

// A message that consists of nothing but one number ("48213", "90.").
const VALUE_ONLY = /^\s*-?\d+(?:[.,]\d+)?\s*[.!]?\s*$/;

// "das war meine PLZ" / "das war die Kundennummer": reclassifies a stored value.
const RECLASSIFY_CUE = /\bdas\s+war\s+(?:meine|die)\s+(plz|postleitzahl|kundennummer|kundennr)\b/i;

/**
 * Extracts slot candidates from one message.
 *
 * - Labelled values are recognised anywhere and in any combination.
 * - Amount correction: if an amount is already known (`amountKnown`), a
 *   correction cue plus a single plausible amount ("Eigentlich lieber 100")
 *   corrects the amount instead of filling `nextSlot`.
 * - Otherwise a single unlabelled number fills `nextSlot`, the slot the
 *   workflow asked for; inside a longer sentence this is reported as
 *   `guessedSlot` so the caller can interpret the message in context.
 * - Any other unlabelled number, or conflicting values for one slot,
 *   marks the extraction as ambiguous.
 */
export function extractSlots(
  text: string,
  nextSlot: WorkflowSlot | null,
  { amountKnown = false }: { readonly amountKnown?: boolean } = {},
): SlotExtraction {
  // Raw tokens per slot; a Set so the same value matched twice is not a conflict.
  const found = new Map<WorkflowSlot, Set<string>>();
  const consumed = new Set<number>();
  const add = (slot: WorkflowSlot, token: string) => {
    // Amounts compare by value ("90,50" equals "90.50"); credentials by exact digits.
    const key = slot === "amount" ? String(toNumber(token)) : token;
    found.set(slot, (found.get(slot) ?? new Set<string>()).add(key));
  };

  // Numbers inside relative phrases are consumed first and never become amounts.
  for (const pattern of RELATIVE_AMOUNT_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const start = match.indices?.[1]?.[0];
      if (start !== undefined) consumed.add(start);
    }
  }
  const relativeAmount = consumed.size > 0;

  for (const { slot, pattern } of LABELS) {
    for (const match of text.matchAll(pattern)) {
      const token = match[1];
      const start = match.indices?.[1]?.[0];
      if (token === undefined || start === undefined) continue;
      if (slot === "amount" && relativeAmount) continue;
      consumed.add(start);
      add(slot, token);
    }
  }

  const unlabelled = [...text.matchAll(NUMBER_PATTERN)]
    .filter((match) => !consumed.has(match.index))
    .map(([token]) => token);

  let ambiguous = false;
  let guessedSlot: WorkflowSlot | null = null;
  const bareNumberAllowed = nextSlot !== null && !(relativeAmount && nextSlot === "amount");
  const bare = found.size === 0 && unlabelled.length === 1 ? (unlabelled[0] ?? null) : null;
  if (
    bare !== null &&
    amountKnown &&
    !relativeAmount &&
    AMOUNT_CORRECTION_CUE.test(text) &&
    isPlausibleAmount(bare)
  ) {
    // "Eigentlich lieber 100" while an amount is known: a correction of that amount.
    add("amount", bare);
  } else if (bare !== null && bareNumberAllowed && nextSlot !== null) {
    // A bare value answers the question the workflow asked.
    add(nextSlot, bare);
    if (!VALUE_ONLY.test(text)) guessedSlot = nextSlot;
  } else if (unlabelled.length > 0) {
    ambiguous = true;
  }

  const reclassifyMatch = RECLASSIFY_CUE.exec(text)?.[1]?.toLowerCase();
  const reclassifiedAs =
    reclassifyMatch === undefined ? null : reclassifyMatch.startsWith("kunde") ? "kundennummer" : "plz";

  const candidates: SlotCandidates = {};
  for (const [slot, values] of found) {
    const [value] = values;
    if (values.size !== 1 || value === undefined) {
      ambiguous = true;
    } else if (slot === "amount") {
      candidates.amount = Number(value);
    } else {
      candidates[slot] = value;
    }
  }

  return { candidates, ambiguous, relativeAmount, reclassifiedAs, guessedSlot };
}

/** Kundennummer: digits only, 3–12 characters (leading zeros kept). */
export function isValidKundennummer(value: string): boolean {
  return /^\d{3,12}$/.test(value);
}

/** German postal code: exactly five digits. */
export function isValidPlz(value: string): boolean {
  return /^\d{5}$/.test(value);
}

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
