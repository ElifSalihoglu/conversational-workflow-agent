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

Requires Node.js `^20.19.0`, `^22.13.0` or `>=24`. Start the backend first (`npm start` in the project root).

The response types come from the backend's shared contract, [`src/contract/chatApi.ts`](../src/contract/chatApi.ts), imported as types only. `src/api.ts` still validates every response at runtime.

Generated answers are requested as a [stream](../docs/architecture.md#streaming): drafts are shown as unfinished and replaced by the final response. `src/notices.ts` holds the texts for rejected requests (409, 429) and expired sessions. The API client and these texts are tested from the root (`npm test`).
