/*
 * Context-aware redaction for text that is sent to the general conversation
 * model (the current message and its short context).
 *
 * The general model must never see credentials or identifiers, but it should
 * keep what makes a question answerable: quantities, years, dates, amounts
 * and units ("400 Watt", "2024", "12.05.2024", "3000 Euro"). So digits are not
 * masked wholesale. Only values that look like identifiers are replaced:
 *
 *   - a value after a credential/identifier label (Kundennummer, PLZ, IBAN, ...);
 *   - an IBAN or e-mail address anywhere;
 *   - a long bare digit run (5+ digits) that is not followed by a unit.
 *
 * Residual risk (documented in docs/security.md): a short bare number without
 * a label is not recognised. Turns that carry labelled workflow values never
 * reach the generator at all (they are treated as mixed intent).
 */

export const REDACTED = "[entfernt]";

// Labels whose following value is always sensitive. Secrets take the next token, ids the next number.
const SECRET_LABEL =
  /\b((?:passwort|password|kennwort|pin|tan|token|api[- ]?key)(?:\s*(?:ist|lautet|is|:|-|=))*\s*)(\S+)/giu;
const ID_LABEL =
  /\b((?:kunde(?:nnummer|nnr)?|customer(?:\s*(?:number|no|nr|id))?|plz|postleitzahl|zip(?:\s*code)?|konto(?:nummer)?|vertragsnummer|zählernummer)\.?(?:\s*(?:ist|lautet|is|doch|eigentlich|:|-|=))*\s*)([A-Za-z]{0,3}\d[\w\-/]*)/giu;
const IBAN = /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?\b/g;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
// 5+ digits, not part of a decimal, date or longer token; unit check happens in the callback.
const LONG_DIGITS = /(?<![\d.,/-])(\d{5,})(?![\d]|[.,]\d)(\s*[\p{L}%€$°]*)/gu;

const UNIT =
  /^\s*(?:€|\$|°|%|euro|eur|cent|dollar|usd|watt|w|wp|kw|kwp|kwh|mwh|wh|volt|v|ampere|a|hz|bar|pa|km|m|cm|mm|meter|kilometer|kg|g|t|tonnen|kilogramm|l|liter|jahre|jahren|jahr|years|monate|monaten|tage|tagen|stunden|std|minuten|sekunden|prozent|grad|stück|stk|mal|people|menschen)(?![\p{L}])/iu;

export type Sanitized = { readonly text: string; readonly redactions: number };

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/**
 * Replaces identifier-like values; idempotent.
 *
 * `secrets` are values the workflow already knows (collected Kundennummer and
 * PLZ, the authenticated customer id). Every occurrence of one is removed,
 * labelled or not, as a whole token: "Wie viel Strom machen 48213 Panels?"
 * must not reveal that 48213 is the customer's number.
 */
export function sanitizeForGeneration(text: string, secrets: readonly string[] = []): Sanitized {
  let redactions = 0;
  const hit = () => {
    redactions += 1;
    return REDACTED;
  };
  let known = text;
  for (const secret of secrets) {
    if (secret.trim() === "") continue;
    const token = new RegExp(String.raw`(?<![\p{L}\p{N}])${escapeRegExp(secret.trim())}(?![\p{L}\p{N}])`, "gu");
    known = known.replace(token, hit);
  }
  const out = known
    .replace(SECRET_LABEL, (_m, label: string) => `${label}${hit()}`)
    .replace(ID_LABEL, (_m, label: string) => `${label}${hit()}`)
    .replace(IBAN, hit)
    .replace(EMAIL, hit)
    .replace(LONG_DIGITS, (match, _digits: string, rest: string) =>
      UNIT.test(rest) ? match : `${hit()}${rest}`,
    );
  return { text: out, redactions };
}
