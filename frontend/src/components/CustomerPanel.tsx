import type { AccountStatus } from '../api'
import { CustomerCard } from './CustomerCard'

type CustomerPanelProps = { readonly account: AccountStatus }

export function CustomerPanel({ account }: CustomerPanelProps) {
  return (
    <aside className="customer-panel">
      <div className="customer-panel__intro">
        <h1>Abschlag verwalten</h1>
        <p className="muted">Kundenservice einfach und sicher.</p>
      </div>
      <CustomerCard account={account} />
    </aside>
  )
}
