import './App.css'
import { ChatPanel } from './components/ChatPanel'
import { CustomerPanel } from './components/CustomerPanel'
import { Header } from './components/Header'
import { useChat } from './useChat'

function App() {
  const { items, account, busy, draft, send } = useChat()

  return (
    <div className="app">
      <Header />
      <main className="layout">
        <CustomerPanel account={account} />
        <ChatPanel
          items={items}
          subtitle={
            account.verified
              ? 'Identität bestätigt · Wie kann ich Ihnen helfen?'
              : 'Wie kann ich Ihnen helfen?'
          }
          busy={busy}
          draft={draft}
          onSend={(text) => void send(text)}
        />
      </main>
    </div>
  )
}

export default App
