# Testing and evaluation

Two different things are checked here: deterministic behaviour of the code (tests, run on every change) and the quality of the model's proposals (an evaluation that calls the real API). Only the first has current results.

## Deterministic tests

```bash
npm test
```

The LLM components are replaced by fakes, so the tests need no API key and no network, and `OPENAI_API_KEY` can be unset. Latest run: **515 tests in 21 files (111 suites), 515 passed, 0 failed, 0 skipped.** The suite runs in a few seconds.

`npm test` runs `scripts/run-tests.mjs`. It finds every `*.test.ts` file under `src/` itself, so discovery does not depend on shell globbing or the Node version, and it fails if no file is found. Tests sit next to the code they cover.

| Area | Files | Tests | What is covered |
|---|---|---|---|
| Business operation | `abschlagChange.test.ts`, `abschlagService.test.ts`, `domain/abschlag.test.ts`, `data/customers.test.ts` | 61 | ±30 % boundaries for both customers to the cent, authentication, current vs. scheduled, idempotency, invalid amounts |
| Parsing | `slots.test.ts` | 36 | Labelled and bare values, corrections, relative amounts, reclassification, cancel and hold cues |
| Workflow | `chat.test.ts`, `abschlagWorkflow.regression.test.ts`, `conversationContext.test.ts`, `executionHold.test.ts`, `smallTalk.test.ts`, `llmFailure.test.ts` | 195 | Multi-turn changes, small talk with and without an active workflow, FAQ interruption, cancel, execution hold, authentication lock, retry with the same `operationId`, history masking, a misbehaving fake interpreter and prompt-injection messages |
| HTTP | `server/server.test.ts`, `server/conversationMemory.test.ts`, `server/llmFailure.test.ts` | 23 | API contract, conversation isolation, history bounds, request validation, log and error privacy |
| General conversation | `conversation/sanitize.test.ts`, `app/hybridConversation.test.ts`, `server/hybridConversation.test.ts` | 109 | Context-aware redaction (quantities, years and amounts kept; identifiers removed), phrase checks without topic blocking, general answers and follow-up context, provider boundaries and output guard, clarification of mixed and unclear intent, topic switch and resumption inside a workflow (state untouched, resume cue, hold never released), the slot gate and per-amount change evidence (unrelated numbers never update slots, whoever proposes them; labelled credentials do not vouch for amounts), redaction of known workflow credentials, credential isolation, prompt injection, generator failure and shared deadline, log privacy, HTTP behaviour |
| LLM plumbing and reliability | `llm/openai.test.ts`, `llm/router.test.ts`, `llm/reliability.test.ts`, `llm/requestReliability.test.ts` | 91 | `OPENAI_*` configuration and validation, error classification, retries, backoff, `Retry-After`, per-attempt and shared deadlines (including the early-timer race), cancellation and timer cleanup, late results of abandoned attempts, monotonic versus wall-clock time, retry exhaustion, permanent failures, the logged outcome of refusals and incomplete or invalid output, preserved error classes and cause chains, log privacy; fake clients and fake time, no network |

Per-area counts add up to the total of 515; the original 405 tests pass, one of them updated (a rejected amount is no longer kept on hold). The workflow, HTTP and LLM tests also cover the failure scenarios: transient and permanent LLM failures, interpreter degradation (no unresolved value is applied, labelled values survive, and an unresolved turn neither authenticates nor executes, so a possible cancellation, correction or go-ahead cannot be acted on), a failed turn leaving state and history untouched, a resend completing the change once, and one shared deadline per turn.

What the tests do **not** show: how the real model behaves. They prove that the code handles any proposal safely, not that the model proposes the right thing.

## LLM evaluation

```bash
npm run eval:faq        # 20 labelled German questions
npm run eval:faq:hard   # 19 harder questions
```

These run the real entry router (`routeMessage`) against the OpenAI API, so they need `OPENAI_API_KEY`, cost money and are not part of `npm test`. They use `OPENAI_MODEL` like the application does (default `gpt-5.4-mini`).

- **What is measured:** whether the router maps a question to the right FAQ id. A `CHANGE_ABSCHLAG` or `UNSUPPORTED` result counts as "no FAQ answer". The report shows accuracy, the *unknown false-positive rate* (how often a question outside the FAQ gets a FAQ answer), latency and the failures.
- **Cases:** `eval/faqCases.ts` (baseline, including out-of-scope questions) and `eval/faqHardCases.ts` (paraphrases, near-misses, individual-amount questions, and a few injection-style questions). Questions are German and refer to the three FAQ topics.
- **Not covered:** the workflow interpreter, change-intent routing, extraction of amounts from sentences, and adversarial robustness. There is no eval set for them.
- **Because the prompts embed the FAQ catalog** (`src/data/faq.ts`), changing the catalog changes the prompts. The catalog was rewritten for this project after the last recorded runs, so older numbers do not apply.

**No evaluation results are recorded for the current catalog and prompts.** Run both commands before quoting accuracy figures.

## What is verified and what is not

| Claim | Status |
|---|---|
| Business rules, parsing, workflow transitions, idempotency, privacy of logs, retry and timeout logic, failure handling | Verified by the 515 deterministic tests (latest run: all passed), using mocked clients and fake time |
| Behaviour against the real OpenAI API under rate limits, outages and slow responses | **Not tested**: no live calls were made. The error classes and headers are taken from the installed SDK's source, and the refusal response shape and token-usage fields from its types |
| Token usage totals | Logged usage is what returned responses report; failed attempts report none, so it is not the total billed |
| TypeScript strictness of backend and `eval/` | `npm run typecheck` passes |
| Frontend lints and builds | `npm run lint` and `npm run build` pass in `frontend/` |
| `npm audit` (both packages, including production-only) | No findings at the last check; re-run before publishing |
| FAQ routing accuracy and false-positive rate with the current catalog | **Not measured** (paid eval not run) |
| Interpreter behaviour, amount extraction and injection resistance with the real model | **Not measured** |
| Frontend behaviour | No automated frontend tests. The layout was checked by hand in a browser before the Phase 3 refactoring; after it, only lint and build were run. At phone width the header title wraps to two lines |
| Behaviour under concurrent use, restarts or sustained load | **Not tested** |
