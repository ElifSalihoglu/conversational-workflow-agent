# Testing and evaluation

Two different things are checked here: deterministic behaviour of the code (tests, run on every change) and the quality of the model's proposals (an evaluation that calls the real API). Only the first has current results.

## Deterministic tests

```bash
npm test
```

The LLM components are replaced by fakes, so the tests need no API key and no network, and `OPENAI_API_KEY` can be unset. Latest run: **308 tests in 14 files (69 suites), 308 passed, 0 failed, 0 skipped.** The suite runs in a few seconds.

`npm test` runs `scripts/run-tests.mjs`. It finds every `*.test.ts` file under `src/` itself, so discovery does not depend on shell globbing or the Node version, and it fails if no file is found. Tests sit next to the code they cover.

| Area | Files | Tests | What is covered |
|---|---|---|---|
| Business operation | `abschlagChange.test.ts`, `abschlagService.test.ts`, `domain/abschlag.test.ts`, `data/customers.test.ts` | 61 | ±30 % boundaries for both customers to the cent, authentication, current vs. scheduled, idempotency, invalid amounts |
| Parsing | `slots.test.ts` | 36 | Labelled and bare values, corrections, relative amounts, reclassification, cancel and hold cues |
| Workflow | `chat.test.ts`, `abschlagWorkflow.regression.test.ts`, `conversationContext.test.ts`, `executionHold.test.ts`, `smallTalk.test.ts` | 175 | Multi-turn changes, small talk with and without an active workflow, FAQ interruption, cancel, execution hold, authentication lock, retry with the same `operationId`, history masking, a misbehaving fake interpreter and prompt-injection messages |
| HTTP | `server/server.test.ts`, `server/conversationMemory.test.ts` | 17 | API contract, conversation isolation, history bounds, request validation, log and error privacy |
| LLM plumbing | `llm/openai.test.ts`, `llm/router.test.ts` | 19 | `OPENAI_MODEL` resolution, request parameters, `RouterError` and `WorkflowInterpreterError` messages and cause chains, output normalisation; fake client, no network |

Per-area counts add up to the total of 308.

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
| Business rules, parsing, workflow transitions, idempotency, privacy of logs | Verified by the 308 deterministic tests (latest run: all passed) |
| TypeScript strictness of backend and `eval/` | `npm run typecheck` passes |
| Frontend lints and builds | `npm run lint` and `npm run build` pass in `frontend/` |
| `npm audit` (both packages, including production-only) | No findings at the last check; re-run before publishing |
| FAQ routing accuracy and false-positive rate with the current catalog | **Not measured** (paid eval not run) |
| Interpreter behaviour, amount extraction and injection resistance with the real model | **Not measured** |
| Frontend behaviour | No automated frontend tests. The layout was checked by hand in a browser before the Phase 3 refactoring; after it, only lint and build were run. At phone width the header title wraps to two lines |
| Behaviour under concurrent use, restarts or sustained load | **Not tested** |
