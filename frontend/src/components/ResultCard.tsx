import type { ResultStatus } from '../types'
import { CheckIcon, InfoIcon } from './icons'

type ResultCardProps = {
  readonly status: ResultStatus
  readonly title: string
  readonly detail: string
}

export function ResultCard({ status, title, detail }: ResultCardProps) {
  return (
    <div className={`result-card result-card--${status}`} role="status">
      <span className="result-card__icon">
        {status === 'success' ? <CheckIcon size={16} /> : <InfoIcon size={16} />}
      </span>
      <div>
        <p className="result-card__title">{title}</p>
        <p className="result-card__detail">{detail}</p>
      </div>
    </div>
  )
}
