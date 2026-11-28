export type Customer = {
  /** Identifier, not a number: leading zeros and exact spelling matter. */
  readonly kundennummer: string;
  /** Postal code, kept as a string for the same reason. */
  readonly plz: string;
  /** Current monthly Abschlag in euros. */
  readonly abschlag: number;
};
