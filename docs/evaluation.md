# Testing and evaluation

Two different things are checked here: deterministic behaviour of the code (tests, run on every change) and the quality of the model's proposals (an evaluation that calls the real API). Only the first has current results.

## Deterministic tests

```bash
npm test
```

The LLM components are replaced by fakes, so the tests need no API key and no network, and `OPENAI_API_KEY` can be unset. Latest run: **622 tests in 39 files (147 suites), 622 passed, 0 failed, 0 skipped.** The suite runs in a few seconds.

`npm test` runs `scripts/run-tests.mjs`. It finds every `*.test.ts` file under `src/` itself, so discovery does not depend on shell globbing or the Node version, and it fails if no file is found. Tests sit next to the code they cover.

| Area | Files | Tests | What is covered |
|---|---|---|---|
| Business operation | `abschlagChange.test.ts`, `abschlagService.test.ts`, `domain/abschlag.test.ts`, `data/customers.test.ts` | 61 | ±30 % boundaries for both customers to the cent, authentication, current vs. scheduled, idempotency, invalid amounts |
| Parsing | `slots.test.ts` | 34 | Labelled and bare values, corrections, relative amounts, reclassification, cancel and hold cues |
| Abschlag workflow | `chat.test.ts`, `abschlagWorkflow.regression.test.ts`, `conversationContext.test.ts`, `executionHold.test.ts`, `smallTalk.test.ts`, `llmFailure.test.ts` | 184 | Multi-turn changes, small talk with and without an active workflow, FAQ interruption, cancel, execution hold, authentication lock, retry with the same `operationId`, history masking, a misbehaving fake interpreter and prompt-injection messages |
| Shared workflow layer and callback | `workflow/credentials.test.ts`, `workflow/cues.test.ts`, `workflow/registry.test.ts`, `llm/workflowInterpreter.test.ts`, `app/callbackWorkflow.test.ts`, `app/workflowIntegration.test.ts` | 48 | The shared authentication step and lockout, cancel and execution cues, registry dispatch and fail-closed routing, interpreter schemas and prompts built from a spec (enums included), the callback workflow (collection, lockout, hold, degraded interpreter, model values accepted only if the message names them, idempotent service), cross-workflow isolation, cancel, hold and retry across workflows, the import boundaries of the generic layer, server wiring |
| HTTP | `server/server.test.ts`, `server/conversationMemory.test.ts`, `server/llmFailure.test.ts`, `server/concurrency.test.ts`, `server/limits.test.ts`, `server/recovery.test.ts`, `server/lifecycle.test.ts` | 39 | API contract, conversation isolation, one turn per conversation (parallel authentication attempts, cancellation during a running turn, lock release after failure), request, concurrent-turn and cross-conversation authentication limits, recovery when saving fails after an operation, session expiry and cleanup, health endpoint, graceful shutdown, history bounds, context token budgets, request validation, log and error privacy |
| General conversation | `conversation/sanitize.test.ts`, `app/hybridConversation.test.ts`, `server/hybridConversation.test.ts` | 112 | Context-aware redaction (quantities, years and amounts kept; identifiers removed), phrase checks without topic blocking, general answers and follow-up context, provider boundaries and output guard, clarification of mixed and unclear intent, topic switch and resumption inside a workflow (state untouched, resume cue, hold never released), the slot gate and per-amount change evidence (unrelated numbers never update slots, whoever proposes them; labelled credentials do not vouch for amounts), redaction of known workflow credentials, credential isolation, prompt injection, generator failure and shared deadline, log privacy, HTTP behaviour |
| Rolling summary | `conversation/summarization.test.ts` | 8 | Batch trigger and rolling update, 600-character bound, skip when too little deadline is left, failure recovery with retry and overflow, redaction of summarizer input and output, output guard, logs without content. Context selection and the shared budget are tested in `conversationContext.test.ts`; the full lifecycle, workflow isolation and storage integrity over HTTP in `server/hybridConversation.test.ts` and `server/conversationMemory.test.ts` |
| LLM plumbing and reliability | `llm/openai.test.ts`, `llm/router.test.ts`, `llm/reliability.test.ts`, `llm/requestReliability.test.ts` | 90 | `OPENAI_*` configuration and validation, error classification, retries, backoff, `Retry-After`, per-attempt and shared deadlines (including the early-timer race), cancellation and timer cleanup, late results of abandoned attempts, monotonic versus wall-clock time, retry exhaustion, permanent failures, the logged outcome of refusals and incomplete or invalid output, preserved error classes and cause chains, log privacy; fake clients and fake time, no network |
| Knowledge and RAG | `rag/config.test.ts`, `rag/ingestion.test.ts`, `rag/storage.test.ts`, `rag/retrieval.test.ts`, `rag/generation.test.ts`, `rag/provenance.test.ts`, `app/knowledge.test.ts` | 46 | Configuration and fail-closed start, loading and chunking the shipped knowledge base, embedding validation and reuse, ingestion, dry run, guarded pruning, query sanitizing, RRF, gate, evidence budget, citation validation, provenance and notices, routing and workflow integration; fake embedder, store and model |

Per-area counts add up to the total of 622. The workflow tests share one harness (`src/app/testing/conversation.ts`), which runs conversations through `handleChatMessage` like the server and fakes only the LLM components. `workflow/types.check.ts` holds compile-time checks of the workflow contracts and is verified by `npm run typecheck`. Line coverage can be measured with `node --import tsx --test --experimental-test-coverage` over the test files (99.19 % lines, 96.13 % branches when last measured, before the memory phases; not enforced). The workflow, HTTP and LLM tests also cover the failure scenarios: transient and permanent LLM failures, interpreter degradation (no unresolved value is applied, labelled values survive, and an unresolved turn neither authenticates nor executes, so a possible cancellation, correction or go-ahead cannot be acted on), a failed turn leaving state and history untouched, a resend completing the change once, and one shared deadline per turn.

**PostgreSQL integration tests** (`npm run test:rag`: `rag/store.integration.ts`, `rag/retrieve.integration.ts`) are not part of `npm test`. They need `RAG_TEST_DATABASE_URL` and work in a temporary schema. Latest run (2026-12-03, temporary local PostgreSQL 17 + pgvector, fake embeddings): **7 of 7 passed.** They do not cover pruning, which is tested only against the in-memory store.

**Persistence integration tests** (`npm run test:db`: `db/persistence.integration.ts`, same database variable) cover migrations, atomic and idempotent operations, restoring conversations after a server restart without collected credentials, and recovery of an operation whose conversation was not saved, and expiry without deleting operations. Latest run (2026-12-03): **5 of 5 passed.**

What the tests do **not** show: how the real model behaves. They prove that the code handles any proposal safely, not that the model proposes the right thing.

## LLM evaluation

```bash
npm run eval:faq        # 20 labelled German questions
npm run eval:faq:hard   # 19 harder questions
```

These run the real entry router (`routeMessage`) against the OpenAI API, so they need `OPENAI_API_KEY`, cost money and are not part of `npm test`. They use `OPENAI_MODEL` like the application does (default `gpt-5.4-mini`).

- **What is measured:** whether the router maps a question to the right FAQ id. Any non-FAQ intent counts as "no FAQ answer". The report shows accuracy, the *unknown false-positive rate* (how often a question outside the FAQ gets a FAQ answer), latency and the failures.
- **Cases:** `eval/faqCases.ts` (baseline, including out-of-scope questions) and `eval/faqHardCases.ts` (paraphrases, near-misses, individual-amount questions, and a few injection-style questions). Questions are German and refer to the three FAQ topics.
- **Not covered:** the workflow interpreter (including the callback interpreter schema), change-intent and `SCHEDULE_CALLBACK` routing, extraction of amounts from sentences, and adversarial robustness. There is no eval set for them.
- **Because the prompts embed the FAQ catalog** (`src/data/faq.ts`), changing the catalog changes the prompts. The catalog was rewritten for this project after the last recorded runs, so older numbers do not apply.

**No evaluation results are recorded for the current catalog and prompts.** Run both commands before quoting accuracy figures.

## Deferred to final evaluation

Not run yet; all three need paid API calls.

- **Live evaluation** of retrieval, grounded answers, citations, provenance handling and injection resistance with the real models. No RAG evaluation set exists yet.
- **Relevance calibration:** choosing and measuring the relevance gate. Until then RAG stays disabled and the server refuses to start with it enabled.
- **FAQ regression:** `npm run eval:faq` and `npm run eval:faq:hard` against the router prompt that now includes `DOCUMENT_QUESTION`. The prompt change applies even while RAG is disabled.

## What is verified and what is not

| Claim | Status |
|---|---|
| Business rules, parsing, workflow transitions, idempotency, privacy of logs, retry and timeout logic, failure handling | Verified by the 622 deterministic tests (latest run: all passed), using mocked clients and fake time |
| Behaviour against the real OpenAI API under rate limits, outages and slow responses | **Not tested**: no live calls were made. The error classes and headers are taken from the installed SDK's source, and the refusal response shape and token-usage fields from its types |
| Token usage totals | Logged usage is what returned responses report; failed attempts report none, so it is not the total billed |
| TypeScript strictness of backend and `eval/` | `npm run typecheck` passes |
| Frontend lints and builds | `npm run lint` and `npm run build` pass in `frontend/` |
| `npm audit` (both packages, including production-only) | No findings on 2026-12-03, after the `cross-spawn` lockfile fix in `frontend/`; re-run before publishing |
| RAG pipeline logic, pruning guards, provenance, disabled and fail-closed behaviour | Verified by deterministic tests with fakes |
| PostgreSQL store and search | 7 of 7 integration tests passed on 2026-12-03; pruning is not covered by them |
| RAG retrieval and answer quality, relevance gate, citation display in the frontend | **Not measured or checked**; see [deferred](#deferred-to-final-evaluation) |
| FAQ routing accuracy and false-positive rate with the current catalog | **Not measured** (paid eval not run) |
| Interpreter behaviour, amount extraction and injection resistance with the real model | **Not measured** |
| Frontend behaviour | No automated frontend tests. The layout was checked by hand in a browser before the Phase 3 refactoring; after it, only lint and build were run. At phone width the header title wraps to two lines |
| Behaviour under concurrent use, restarts or sustained load | Only the per-conversation lock and the in-memory limits are tested; restarts are covered by the persistence integration tests; concurrency across conversations and load are **not tested** |
| Summary quality, length compliance and injection behaviour of the real summarizer | **Not measured**: the summarizer prompt has never run against the real model |
| Memory test gaps | Not covered: that a stored summary and pending messages lose a credential collected later on a non-general turn (only the append path is unit-tested); `llm/summarizer.ts` itself (as for the generator, only fakes of the component are used); `contextStats` with a summary or pending messages; repeated summarizer failures across many turns (the retry on every turn is documented, not tested) |
