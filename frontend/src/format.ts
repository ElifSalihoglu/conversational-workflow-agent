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

/** The section if there is one, else the file: "Umzug > Umzug melden", "zaehlerablesung.pdf" */
export const formatSourceTitle = ({ sourceId, section }: Citation): string => section || sourceId

/** Where it is, beyond the title: "umzug.md", "zaehlerablesung.pdf · Seite 2", "Seite 2" */
export const formatSourceDetail = ({ sourceId, section, page }: Citation): string =>
  [section ? sourceId : undefined, page === undefined ? undefined : `Seite ${page}`].filter(Boolean).join(' · ')
