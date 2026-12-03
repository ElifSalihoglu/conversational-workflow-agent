/*
 * Deterministic checks around the general conversation model. They are
 * deliberately narrow and phrase-based, not topic keyword lists: general
 * educational questions that merely mention a word like "Abschlag" or
 * "Tarif" are the model's call. Only wording that clearly refers to the
 * customer's own account or to this provider is caught here, as a second line
 * of defence behind the router/interpreter classification.
 */
import { extractSlots } from "./slots";

const L = String.raw`\p{L}`;

// "mein Vertrag", "meine letzte Rechnung", "Ihre Tarife", "my bill", "your prices": possessive + account/provider noun.
const ACCOUNT_SPECIFIC: readonly RegExp[] = [
  new RegExp(
    String.raw`(?<![${L}])(?:mein(?:e|en|em|er|es)?|unser(?:e|en|em|er|es)?)\s+(?:[${L}]+\s+){0,2}?(?:abschlag|abschläge|abschlags\w*|vertrag|verträge|rechnung\w*|tarif\w*|zähler\w*|kundennummer|konto|verbrauch|abrechnung\w*|stromanbieter|energieversorger)(?![${L}])`,
    "iu",
  ),
  new RegExp(
    String.raw`(?<![${L}])(?:ihr(?:e|en|em|er|es)?|euer(?:e|en)?)\s+(?:[${L}]+\s+){0,2}?(?:tarif\w*|preis\w*|angebot\w*|kundenservice|vertrag\w*|vertragsbedingung\w*|bedingung\w*|kündigungs\w*|öffnungszeit\w*|abschlag\w*)(?![${L}])`,
    "iu",
  ),
  /\bbei\s+(?:euch|ihnen)\b/i,
  /\b(?:my|our)\s+(?:\w+\s+){0,2}?(?:bills?|invoices?|contracts?|accounts?|tariffs?|meters?|installments?|usage|payments?)\b/i,
  /\byour\s+(?:\w+\s+){0,2}?(?:tariffs?|prices?|rates?|plans?|offers?|customer service|contracts?|terms|opening hours)\b/i,
];

/** The message asks about the customer's own account or this provider. */
export function isAccountSpecific(message: string): boolean {
  return ACCOUNT_SPECIFIC.some((pattern) => pattern.test(message));
}

const CREDENTIAL_WORDS = String.raw`kundennummer|plz|postleitzahl|passwort|password|kennwort|iban|pin|tan|customer number|zip code|bank details|bankverbindung`;
// The reply asks for, or tells the customer to hand over, credentials.
const SOLICITS_CREDENTIALS = new RegExp(
  String.raw`(?:geben sie|nennen sie|senden sie|schicken sie|teilen sie|schreiben sie|please (?:provide|send|enter|share|give|tell)|send me|tell me|give me)[^.?!]{0,60}(?:${CREDENTIAL_WORDS})`,
  "iu",
);
// The reply speaks for the provider or about the customer's account.
const SPEAKS_FOR_PROVIDER: readonly RegExp[] = [
  new RegExp(String.raw`(?<![${L}])(?:wir|unser(?:e|en|em|er|es)?)\s+(?:[${L}]+\s+){0,2}?(?:bieten|tarif\w*|preis\w*|vertr\w*|abschlag\w*|kundenservice|angebot\w*)`, "iu"),
  /\bbei uns\b/i,
  /\b(?:we|our)\s+(?:\w+\s+){0,2}?(?:offer|tariffs?|prices?|plans?|customers?)\b/i,
  new RegExp(String.raw`(?<![${L}])(?:ihr(?:e|en|em)?|your)\s+(?:[${L}]+\s+)?(?:abschlag\w*|kundennummer|vertrag\w*|tarif\w*|rechnung\w*|account|contract|bill|tariff)`, "iu"),
];

export type OutputViolation = "solicits_credentials" | "speaks_for_provider";

/** Why a generated reply must not be shown, or null if it passes. */
export function outputViolation(reply: string): OutputViolation | null {
  if (SOLICITS_CREDENTIALS.test(reply)) return "solicits_credentials";
  if (SPEAKS_FOR_PROVIDER.some((pattern) => pattern.test(reply))) return "speaks_for_provider";
  return null;
}

const CHANGE_VERB = String.raw`(?:änder(?:n|e)|anpassen|passe|erhöh(?:en|e)|senk(?:en|e)|reduzier(?:en|e)|setz(?:en|e))`;
const CHANGE_REQUEST: readonly RegExp[] = [
  new RegExp(String.raw`(?<![${L}])abschlag\w*[^.?!]*(?<![${L}])${CHANGE_VERB}(?![${L}])`, "iu"),
  new RegExp(String.raw`(?<![${L}])${CHANGE_VERB}(?![${L}])[^.?!]*(?<![${L}])abschlag\w*`, "iu"),
  /\b(?:change|adjust|update|set|raise|lower)\b[^.?!]*\b(?:abschlag|monthly payment|installment)\b/i,
];

/** Wording that asks to change the Abschlag. */
export const isChangeRequest = (message: string): boolean => CHANGE_REQUEST.some((pattern) => pattern.test(message));

/**
 * A message that was classified as general conversation but also carries a
 * transactional request or labelled credentials. Such a message is ambiguous:
 * it is clarified, never answered, and never applied to a workflow.
 */
export function hasTransactionalSignal(message: string): boolean {
  const { candidates } = extractSlots(message, null);
  if (candidates.kundennummer !== undefined || candidates.plz !== undefined) return true;
  return isChangeRequest(message);
}

// Whole message only: "Weiter.", "Okay, machen wir weiter", "Let's continue".
const RESUME_PATTERN =
  /^\s*(?:(?:ok(?:ay)?|gut|alles klar|also|ja|so)[\s,.!]*)?(?:(?:dann\s+)?(?:machen wir|lass(?:en)? (?:uns|sie uns))\s+(?:jetzt\s+)?weiter(?:machen)?|weiter(?:\s+bitte)?|zurück zur (?:änderung|abschlagsänderung|abschlagsanpassung)|zurück zum abschlag|let'?s (?:continue|go on|get back)|continue|back to (?:the|my) (?:change|payment)|where were we)\s*[.!?]?\s*$/iu;

/** "Okay, machen wir weiter": return to the paused workflow. Not an execution go-ahead. */
export function isResumeCue(message: string): boolean {
  return RESUME_PATTERN.test(message);
}
