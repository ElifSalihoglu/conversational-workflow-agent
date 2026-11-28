# Frontend

React + TypeScript + Vite chat UI for [conversational-workflow-agent](../README.md).
It renders backend results only; all business rules live in the backend. The UI text is German. All customer data shown comes from fictional demonstration fixtures.

See the [project README](../README.md) for setup and architecture.

```bash
npm install
npm run dev     # http://localhost:5173, proxies /api to http://127.0.0.1:3000
npm run build
npm run lint
```

Requires Node.js `^20.19.0` or `>=22.12.0`. Start the backend first (`npm start` in the project root).
