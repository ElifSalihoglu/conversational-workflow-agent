export function Header() {
  return (
    <header className="header">
      <span className="header__brand">Service Assistant</span>
      <span className="header__status">
        Digitaler Kundenservice <span aria-hidden="true">•</span>{' '}
        <span className="header__online">Online</span>
      </span>
    </header>
  )
}
