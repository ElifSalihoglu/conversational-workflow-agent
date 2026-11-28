import type { AccountStatus } from '../api'
import { formatMonthlyAmount } from '../format'
import { CheckIcon } from './icons'

type CustomerCardProps = { readonly account: AccountStatus }

const EMPTY = '—'

/** Renders the verification status reported by the backend; decides nothing itself. */
export function CustomerCard({ account }: CustomerCardProps) {
  return (
    <section className="card customer-card" aria-labelledby="customer-card-title">
      <div className="customer-card__head">
        <h2 id="customer-card-title" className="card__title">
          Kundenkonto
        </h2>
        {account.verified ? (
          <span className="badge badge--success">
            <CheckIcon size={12} />
            Identität bestätigt
          </span>
        ) : (
          <span className="badge badge--neutral">Nicht verifiziert</span>
        )}
      </div>

      <dl className="customer-card__details">
        <div>
          <dt>Kundennummer</dt>
          <dd>{account.verified ? account.kundennummer : EMPTY}</dd>
        </div>
        <div>
          <dt>Aktueller Abschlag</dt>
          <dd className="customer-card__amount">
            {account.verified ? formatMonthlyAmount(account.abschlag) : EMPTY}
          </dd>
        </div>
      </dl>
    </section>
  )
}
