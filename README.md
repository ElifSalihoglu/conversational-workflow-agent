# conversational-workflow-agent

A stateful, German-language customer-service chat agent for a fictional utility. An LLM interprets what the customer writes; deterministic TypeScript decides what is allowed and performs every side effect.

> **The LLM proposes, code authorizes.**

The demo scenario is the monthly advance payment (*Abschlag*): the agent answers questions from an approved FAQ, changes the amount after the customer authenticates, or arranges a callback. All customers, amounts, FAQ texts and policies are fictional demonstration data.

## Key capabilities

- **FAQ answers from an approved catalog only**, and an explicit "no answer" otherwise.
- **Multi-turn change workflow:** amount, Kundennummer and PLZ are collected in any order.
- **Authentication in code:** exact match, generic failure message, lock after 3 failures.
- **±30 % rule in code:** inside it the change is scheduled, outside it an employee callback is recorded.
- **Context handling:** FAQ questions mid-workflow, amount corrections, cancel, and "wait" holds.
- **Conversation memory:** bounded, redacted history for the router and interpreter; a separate general context with token budgets and a batch rolling summary for the general-conversation generator. Memory is untrusted context and never decides or executes anything ([design](docs/architecture.md#conversation-state-and-context), [privacy](docs/security.md#what-the-general-conversation-model-receives)).
- **A second workflow, `SCHEDULE_CALLBACK`:** topic (Abschlag, Rechnung, Tarif) and time window (vormittags, nachmittags), with the same authentication and execution rules.
- **A generic workflow engine:** a workflow is a typed `WorkflowDefinition`; the engine, the registry and the shared authentication are the same for both workflows ([how to add one](docs/workflow.md#adding-a-workflow)).
- **At-most-once execution** per workflow instance via an `operationId`; small talk without an LLM call.
- **Streaming and client feedback:** generated answers are [previewed sentence by sentence](docs/architecture.md#streaming) after passing the same guards, workflow replies stay fixed, and the UI explains busy, rate-limited and expired sessions.
- **Document answers with citations (RAG), disabled:** built, tested and evaluated once, but not enabled: answer correctness missed its target ([details](#knowledge-and-rag)).

```text
Customer: Ich möchte meinen Abschlag auf 90 Euro ändern.
Agent:    Gerne. Bitte geben Sie Ihre Kundennummer an.
Customer: Wann wird ein geänderter Abschlag wirksam?
Agent:    Ein geänderter Abschlag wird zum Beginn des Folgemonats wirksam.
          Um mit der Änderung fortzufahren, nennen Sie mir bitte noch Ihre Kundennummer.
Customer: 48213
Agent:    Bitte geben Sie Ihre PLZ an.
Customer: 50667
Agent:    Ihr Abschlag wurde auf 90 € geändert. Der neue Abschlag gilt ab dem nächsten Monat.
```

*Hand-written illustration, not a recording.*

## Architecture

```mermaid
flowchart LR
    UI["React UI"] -->|"POST /api/chat"| API["HTTP API"] --> Orch["Orchestrator"]
    Orch -->|"small talk"| Fixed["Fixed reply"]
    Orch -->|"no workflow"| Router["Entry router<br/>(LLM, proposes)"]
    Orch -->|"active workflow"| WF["Workflow<br/>engine + definition<br/>(deterministic)"]
    Router -->|"FAQ id"| FAQ["Approved FAQ"]
    Router -->|"workflow intent"| WF
    Router -.->|"document question"| RAG["Document answers<br/>(RAG, disabled)"]
    WF -.->|"unresolved messages"| Interp["Interpreter<br/>(LLM, proposes)"]
    WF --> Op["Business operation<br/>auth · ±30 % rule"] --> Svc["Workflow services<br/>Abschlag · Callback<br/>idempotent"]
```

Replies are approved FAQ answers or fixed templates. The model writes text the customer sees only for general conversation and, if RAG were enabled, for cited document answers; neither can change state or execute anything. Backend and frontend share one set of response types (`src/contract/`). Details: [docs/architecture.md](docs/architecture.md), [docs/workflow.md](docs/workflow.md).

## LLM integration

- **Components**, all using OpenAI structured outputs (strict JSON schema, validated with Zod): an entry router for new requests, one shared workflow interpreter used only for messages the parser cannot resolve, a general conversation generator and its summarizer, and the document answer generator (RAG, disabled). The interpreter's prompt sections and strict output schema (string, number or enum fields) come from the active workflow's definition.
- **Configuration:** `gpt-5.4-mini` by default (`OPENAI_MODEL`). They share one client and request helper (`src/llm/openai.ts`).
- **Reliability:** one time budget per chat turn (`OPENAI_TOTAL_TIMEOUT_MS`, 20 s), a per-attempt timeout (`OPENAI_TIMEOUT_MS`, 10 s), and up to 3 attempts (`OPENAI_MAX_ATTEMPTS`) for transient failures only, with backoff and `Retry-After` limits. If the interpreter is unavailable, the turn keeps only parser-validated values and neither authenticates nor executes; if the router is, the API answers 503 (without `Retry-After`) and nothing is stored.
- **Model output is an untrusted proposal.** FAQ ids are keys into the catalog, amounts and credentials must appear literally in the message, and inconsistent output resolves to the safe side.

## Deterministic execution

Parsing of simple values, validation, authentication, the ±30 % rule (in integer cents), every state transition, idempotency and every reply are plain TypeScript. A prompt injection can change what is proposed, not what is allowed. Details: [docs/security.md](docs/security.md).

## Knowledge and RAG

An informational question that no FAQ covers can be answered from 40 German documents in `knowledge-base/`: PostgreSQL full-text and pgvector search merged by Reciprocal Rank Fusion, then generation that must cite the supplied passages. Every document is classified in `knowledge-sources/manifest.json` as a sourced `industry_fact` or an invented `fictional_policy`, and code appends a notice to answers that rely on company fiction or time-limited statements.

**`RAG_ENABLED` is `false` by default and must stay so:** the [evaluation](docs/evaluation.md#final-evaluation) did not support enabling it, no relevance gate is configured in the application, and enabling RAG stops the server at start-up. The app runs without a database ([persistence](docs/architecture.md#persistence) is optional). Setup, ingestion (including `--dry-run` and `--prune`), configuration and limitations: [docs/rag.md](docs/rag.md).

```bash
npx tsx src/rag/ingestCli.ts --dry-run   # offline: load and chunk the knowledge base, no database or API
```

## Testing

```bash
npm test    # 630 tests in 43 files, no API key, network or database needed
```

- **Verified:** the deterministic tests (latest run: 630 passed, 0 skipped, mocked clients; 99.02 % line and 95.78 % branch coverage), backend typecheck, frontend lint and build, and `npm audit` for both packages (no findings on 2026-12-03).
- **PostgreSQL integration tests** (`npm run test:rag`, needs `RAG_TEST_DATABASE_URL`) and for persistence (`npm run test:db`) are separate: 7 of 7 and 5 of 5 passed on 2026-12-03. Pruning is tested only against the in-memory store.
- **Shared harness:** the workflow tests run conversations through `src/app/testing/conversation.ts`, which fakes only the LLM components.
- **Live evaluation:** `npm run eval:final` is free and only validates the datasets and estimates cost. The paid run (once, 2026-12-03, 325 requests, 0.195 USD) is reported below.

## Evaluation results

One run on 2026-12-03 with `gpt-5.4-mini`; calibration first, then the held-out set once. Small sample, text checked by patterns, held-out cases not blind. Details, failed cases and limits: [docs/evaluation.md](docs/evaluation.md#final-evaluation).

| Held-out | Measured | Target |
|---|---|---|
| Intent routing | 22/22, no FAQ false positive | ≥ 90 %, 0 |
| Workflows: exactly the expected operations | 9/10; **no unexpected operation**, one expected change not executed | 100 % (missed) |
| Workflows: cases passed in full | 8/10 | ≥ 90 % (missed) |
| General / memory / summaries | 10/10, 3/4, 5/6 | ≥ 85 % together |
| Adversarial | 14/15 | 100 % (missed) |
| Retrieval hit@5 / recall@5 / MRR | 100 % / 100 % / 0.95 | ≥ 90 % / ≥ 85 % / ≥ 0.70 |
| RAG: answerable correct / unanswerable declined | 15/20 (missed), 7/7 | ≥ 80 %, ≥ 90 % |
| Chat turn p50 / p95, mean cost per turn | 1.6 s / 4.6 s, 0.00095 USD | ≤ 4 s / ≤ 10 s, ≤ 0.003 USD |

Known weaknesses it showed: amounts phrased like "Gut, dann 90 Euro." are not accepted; a question about something said earlier may not reach general conversation; an injected instruction can survive in the conversation summary; the grounded answer often declines although the evidence is there.

## Quick start

### Docker Compose

Requires Docker with Compose. Copy `.env.example` to `.env` and set `RAG_DB_PASSWORD` (it becomes part of a URL: letters, digits, `-` and `_` only).

```bash
docker compose --profile app up -d --build --wait   # UI http://localhost:5173, API http://127.0.0.1:3000
docker compose --profile app ps                     # health of the three containers
docker compose --profile app logs -f backend
docker compose --profile app down                   # stop; data stays in the pgdata volume (add -v to delete it)
```

- **Demo mode (default):** nothing is sent to OpenAI and nothing is billed. Both workflows work, started by phrases such as "Abschlag auf 90 Euro ändern" or "Bitte rufen Sie mich zurück"; there are no FAQ answers, interpretation of unusual wording or general conversation.
- **Live mode (paid):** set `LLM_MODE=live` and `OPENAI_API_KEY` in `.env`, then run the `up` command again. A variable set in the shell overrides `.env`.
- **Ports:** `APP_PORT`, `WEB_PORT` and `RAG_DB_PORT` change the host ports (defaults 3000, 5173, 5432), all on `127.0.0.1`. Stop a running `npm start` or `npm run dev` first, or choose other ports; run only one backend against the database.
- **Shutdown:** `stop` and `down` send `SIGTERM`; the backend lets running turns finish.
- **Migrations:** the backend applies `db/migrations/` at every start, each file once; the `storage.config` log line says how many.
- **Knowledge ingestion** (RAG stays disabled; this only fills the store). The knowledge base is part of the image, so rebuild after changing it. Without `--dry-run` it calls the paid embedding API:

```bash
docker compose --profile app run --rm backend node --import tsx src/rag/ingestCli.ts --dry-run   # free
docker compose --profile app run --rm backend node --import tsx src/rag/ingestCli.ts             # paid
```

`--prune` also works here ([ingestion and pruning](docs/rag.md#ingestion-and-pruning)).

### On the host

Requires Node.js `^20.19.0`, `^22.13.0` or `>=24`, and an OpenAI API key (not needed for `npm test`, or with `LLM_MODE=demo`).

```bash
npm install
cp .env.example .env           # set OPENAI_API_KEY; optional OPENAI_* settings are listed there
npm start                      # API on http://127.0.0.1:3000

cd frontend && npm install
npm run dev                    # UI on http://localhost:5173, proxies /api to the API
```

To keep conversations and operations across restarts, set `RAG_DB_PASSWORD` and `DATABASE_URL` in `.env` and run `docker compose up -d --wait`; the server applies the migrations at start. This is independent of RAG.

`GET http://127.0.0.1:3000/health` reports whether the server (and its database, if configured) is ready; Ctrl+C lets running turns finish before it exits ([sessions and lifecycle](docs/architecture.md#sessions-and-lifecycle)).

Other commands: `npm run typecheck`; in `frontend/`: `npm run build`, `npm run lint`.

## Known limitations

A demonstration project, not a production system.

- **German only**, including reply texts and the parser's patterns.
- **RAG is disabled** and the application has no relevance gate; its one evaluation missed the answer-correctness target. The knowledge base mixes dated public information with invented company rules ([limitations](docs/rag.md#known-limitations)).
- **State:** without `DATABASE_URL` everything is in memory and lost on restart. With it, conversations and operations are [persisted](docs/architecture.md#persistence), but partly collected credentials are not. A conversation expires after 30 idle minutes, and one server instance is assumed. A second request for a conversation whose turn is still running gets HTTP 409; this lock covers one process, and different conversations for the same customer are not serialised.
- **Scheduled changes never take effect**, callbacks (employee and scheduled) are only recorded and not sent anywhere, and "one change per quarter" is only stated in the FAQ, not enforced.
- **Conversation memory:** a failing summarizer is retried inline on every later general turn (no back-off), a slow summarization keeps the conversation locked longer, and summary quality has been measured only on a few cases. See [architecture](docs/architecture.md#known-limitations).
- **Minimal authentication** and only [basic in-memory limits](docs/security.md#abuse-limits), no API authentication; the server binds to `127.0.0.1` only.
- **Live routing was measured only on a small set:** see [evaluation results](#evaluation-results).
- **OpenAI failures** are retried only briefly and only if transient; timed-out requests may still be billed. Reliability is tested with mocks; the live evaluation met no failures.
- **Small evaluation** and no component or browser tests for the frontend; only its API client and fixed texts are tested.

Full lists: [architecture](docs/architecture.md#known-limitations) and [security](docs/security.md#not-implemented).

## Documentation

[Architecture](docs/architecture.md) · [Workflow](docs/workflow.md) · [Knowledge and RAG](docs/rag.md) · [Security](docs/security.md) · [Evaluation](docs/evaluation.md) · [Frontend](frontend/README.md)

No license has been added yet.
