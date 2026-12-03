import type { Citation } from './api'

const euro = new Intl.NumberFormat('de-DE', {
  style: 'currency',
  currency: 'EUR',
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
})

/** 95 → "95 € / Monat" */
export const formatMonthlyAmount = (amount: number): string =>
  `${euro.format(amount)} / Monat`

/** "umzug.md · Umzug > Umzug melden", "zaehlerablesung.pdf · Seite 2" */
export const formatSource = ({ sourceId, section, page }: Citation): string =>
  [sourceId, section, page === undefined ? undefined : `Seite ${page}`].filter(Boolean).join(' · ')
