const euro = new Intl.NumberFormat('de-DE', {
  style: 'currency',
  currency: 'EUR',
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
})

/** 95 → "95 € / Monat" */
export const formatMonthlyAmount = (amount: number): string =>
  `${euro.format(amount)} / Monat`
