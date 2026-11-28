/** Maximum allowed change relative to the current Abschlag, in percent. */
export const MAX_ABSCHLAG_CHANGE_PERCENT = 30;

/**
 * Upper bound for a plausible monthly amount. This is an input sanity check,
 * not the ±30% business rule: larger values are rejected as invalid input
 * instead of being escalated.
 */
export const MAX_PLAUSIBLE_ABSCHLAG = 10_000;

/** A requested amount is valid if it is positive, plausible and in whole cents. */
export function isValidAbschlagAmount(amount: number): boolean {
  return (
    Number.isFinite(amount) &&
    amount > 0 &&
    amount <= MAX_PLAUSIBLE_ABSCHLAG &&
    // At most two decimals; the tolerance absorbs float noise (95.1 * 100 = 9509.999…).
    Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-6
  );
}

const toCents = (euros: number): number => Math.round(euros * 100);

/** Equality in whole cents, so e.g. 80 and 80.000001 are the same amount. */
export function isSameAbschlagAmount(a: number, b: number): boolean {
  return toCents(a) === toCents(b);
}

/**
 * True if the requested amount is within ±30% of the current amount,
 * boundaries included. Compares whole cents in integer arithmetic, because
 * euro percentages in floating point are inexact (3 * 0.7 = 2.0999999999999996).
 * Both amounts must be finite and positive; anything else is never allowed
 * (explicit, so e.g. 0 → 0 is not "within 30% of 0").
 */
export function isAbschlagChangeAllowed(
  currentAmount: number,
  requestedAmount: number,
): boolean {
  const isPositive = (amount: number) => Number.isFinite(amount) && amount > 0;
  if (!isPositive(currentAmount) || !isPositive(requestedAmount)) {
    return false;
  }
  const current = toCents(currentAmount);
  const requested = toCents(requestedAmount);
  // requested / current within [0.7, 1.3], scaled by 100 to stay in integers.
  return (
    requested * 100 >= current * (100 - MAX_ABSCHLAG_CHANGE_PERCENT) &&
    requested * 100 <= current * (100 + MAX_ABSCHLAG_CHANGE_PERCENT)
  );
}
