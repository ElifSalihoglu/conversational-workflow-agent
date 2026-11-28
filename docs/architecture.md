# Architecture

The principle behind every design choice: **the LLM proposes, code authorizes.** The model interprets German free text. Deterministic TypeScript validates what the model proposes, makes every decision, changes state, performs side effects and writes every reply the customer sees.

See also: [workflow](workflow.md), [security](security.md), [evaluation](evaluation.md).

## Request flow

```mermaid
flowchart TD
    UI["React frontend<br/>(frontend/)"] -->|"POST /api/chat<br/>{ message, conversationId }"| API["HTTP API<br/>src/server"]
    API <-->|"state + history<br/>per conversationId"| Store[("Conversation store<br/>in memory")]
    API --> Orch["Orchestrator<br/>src/app/chat.ts"]

    Orch -->|"exact small talk"| Fixed["Fixed reply"]
    Orch -->|"no active workflow"| Router["Entry router (LLM)<br/>FAQ · CHANGE_ABSCHLAG · UNSUPPORTED"]
    Orch -->|"active workflow"| WF["Abschlag workflow<br/>src/app/abschlagWorkflow.ts"]

    Router -->|"faqId"| FAQ["Approved FAQ catalog"]
    Router -->|"CHANGE_ABSCHLAG"| WF
    WF -->|"unresolved message only"| Interp["Workflow interpreter (LLM)<br/>proposal only"]
    Interp -.->|"validated candidates"| WF

    WF -->|"authenticated + amount known"| Op["Business operation<br/>src/app/abschlagChange.ts"]
    Op --> Rules["authenticateCustomer<br/>isAbschlagChangeAllowed"]
    Op --> Svc["AbschlagService<br/>idempotent per operationId"]
```

For each message the orchestrator (`src/app/chat.ts`) works in this order:

1. A message that is **exactly** a small-talk phrase ("Hallo", "Danke") gets a fixed reply with no LLM call. During a workflow it only repeats the pending prompt.
2. With an **active workflow**, the workflow handles the message from its state. The entry router is not called.
3. Otherwise the **entry router** (LLM) proposes `FAQ`, `CHANGE_ABSCHLAG` or `UNSUPPORTED`, and code decides what happens.

Every reply is an approved FAQ answer or a fixed template (`src/app/workflowMessages.ts`, `src/data/faq.ts`). The model never writes text the customer sees.

## Modules and dependency direction

Each arrow means "imports from".

| Module | Responsibility | Depends on |
|---|---|---|
| `src/contract/chatApi.ts` | HTTP response types shared by backend and frontend. Types only; the single definition of the slot names and small-talk categories | the FAQ id type from `domain/faq` |
| `src/app/workflowMessages.ts` | Fixed German reply templates | nothing |
| `src/app/slots.ts` | Deterministic parsing of amounts, credentials, cancel, hold and relative-amount phrases | `contract`, `domain` |
| `src/app/slotCollection.ts` | Combines candidates from parser, router and interpreter, reclassifies credentials, validates and merges them into the next workflow state. Never replies, authenticates or executes | state, domain rules, `slots.ts` |
| `src/app/abschlagWorkflow.ts` | Orchestrates one turn: execution holds, interpretation, authentication, the business operation, the reply | the modules above, `abschlagChange.ts`, interpreter types |
| `src/app/abschlagChange.ts` | The business operation: authentication check, authoritative current amount, ±30 % rule, one side effect. No LLM, no conversation, no reply text | `data`, `domain`, `AbschlagService` |
| `src/app/abschlagService.ts` | Side-effect boundary with idempotency per `operationId` (in memory) | nothing |
| `src/llm/reliability.ts` | `OPENAI_*` timeout and retry settings, failure classification, the bounded retry loop with its deadline, and the per-turn LLM context | `openai` (error classes), logger type |
| `src/llm/openai.ts` | OpenAI client (SDK retries off), `OPENAI_MODEL`, and the structured-output request both LLM components make, run under `reliability.ts` | `openai`, `zod`, `reliability.ts` |
| `src/llm/router.ts`, `src/llm/workflowInterpreter.ts` | Prompt, schema and normalisation of one LLM component each, with their own error class | `llm/openai.ts`, FAQ catalog |
| `src/conversation/` | Workflow state type, bounded digit-masked history, conversation store | `contract` |
| `src/observability/logger.ts` | JSON event logger restricted to primitive values | nothing |
| `src/server/` | HTTP API, request validation, request/conversation/operation correlation | everything above |

The frontend imports the contract as types only (`frontend/src/api.ts`), so nothing from the backend is bundled, and it keeps validating each response at runtime. Its Vite proxy forwards `/api` to `127.0.0.1:3000`.

## LLM integration

There are two LLM components. Both use the OpenAI Responses API with structured outputs (strict JSON schema, parsed and validated with Zod) and low reasoning effort.

| Component | When it runs | What it may return |
|---|---|---|
| Entry router (`router.ts`) | A non-small-talk message while no workflow is active | Intent, FAQ id, candidate amount |
| Workflow interpreter (`workflowInterpreter.ts`) | Inside a workflow, only when the parser cannot resolve the message | `SLOT_VALUES`, `FAQ`, `CANCEL`, `UNSUPPORTED`, `UNCLEAR` |

- **Configuration:** `OPENAI_API_KEY` is required for anything that calls the model. The other variables are optional, and unset or blank means the default:

  | Variable | Default | Valid range | Meaning |
  |---|---|---|---|
  | `OPENAI_MODEL` | `gpt-5.4-mini` | any model name | Model for the router, the interpreter and the eval commands |
  | `OPENAI_TIMEOUT_MS` | `10000` | 1 000 – 120 000 | Timeout of one attempt |
  | `OPENAI_TOTAL_TIMEOUT_MS` | `20000` | 1 000 – 300 000, at least the attempt timeout | Time budget shared by all LLM calls (and retries) of one chat turn |
  | `OPENAI_MAX_ATTEMPTS` | `3` | 1 – 5 | Attempts per call, first try included; 1 disables retries |

  An invalid value stops the server at start-up with a message naming the variable.
- **Shared plumbing:** `src/llm/openai.ts` holds one lazily created client and the request call. Prompts, schemas and the interpretation of the result stay in each component. Each component keeps its own error class (`RouterError`, `WorkflowInterpreterError`), messages and `cause` chain, which the server logs as type names and upstream status only.
- **FAQ grounding:** a FAQ id is only a key into the catalog. It is allowed only if the approved answer directly answers the question; similar topics and individual or future amounts do not qualify. Everything else gets the fixed fallback "Dazu finde ich in den vorliegenden FAQ keine Information." plus what the agent can do. Both prompts are built from `src/data/faq.ts`, so changing the catalog changes the prompts and the evaluation should be re-run.
- **Output handling:** inconsistent output resolves to the safe side (`FAQ` without an id becomes `UNSUPPORTED`, `SLOT_VALUES` without a value becomes `UNCLEAR`). A failed LLM call never changes the stored state: the turn either degrades (interpreter only, see below) or fails, and nothing is saved for a failed turn.
- **Call count:** the router runs for every non-small-talk message while no workflow is active; the interpreter only for workflow messages the parser cannot resolve. In the tests, simple slot values ("48213", "PLZ 50667", "auf 90 Euro") never reach the interpreter.

### Reliability

All LLM calls go through `src/llm/reliability.ts`. The SDK's own retries are switched off (`maxRetries: 0`, per client and per request), so retries never stack.

- **One budget per turn.** The orchestrator creates one deadline per chat turn and passes it, with the request logger, to the router and the interpreter. A router call followed by an interpreter call share `OPENAI_TOTAL_TIMEOUT_MS`; a call that starts after the deadline fails without a request. Each attempt is also limited by `OPENAI_TIMEOUT_MS` and by what is left of the deadline.
- **What the deadline guarantees.** The call returns or fails once the deadline has passed (plus timer granularity of about a millisecond), and never starts an upstream request after that. It covers the asynchronous operation: request, response body, and waits between attempts. It aborts the request signal, and it also ends the wait if an operation ignores the signal. The deadline signal is aborted only when the clock agrees that the deadline has passed (a timer that wakes up early re-arms), so a call and the next call of the same turn always agree on whether budget is left. Timers and abort listeners are released in all cases.
- **What it does not guarantee.** Aborting stops our side of the connection only: the upstream may keep processing, and billing, the request. An operation that ignores its signal is abandoned, not stopped: its late result or error is discarded, so it causes no retry, no state change, no unhandled rejection and no log entry. Synchronous work (parsing a small response) cannot be interrupted. If the browser disconnects during a turn, the turn still completes; there is no cancellation on client disconnect.
- **Clocks.** Deadlines, attempt timeouts, waits and logged durations use the monotonic clock (`performance.now()`), so a wall-clock jump changes nothing. Only an HTTP-date `Retry-After` is read against the wall clock, and it is converted into a relative wait that is then applied on the monotonic clock.
- **Retries:** only transient failures, up to `OPENAI_MAX_ATTEMPTS`, with exponential backoff (500 ms doubling to 4 s, half of it random). A `Retry-After` or `retry-after-ms` hint is waited for if it is at most 10 s and fits the budget; otherwise the call fails at once. `x-should-retry: false` stops a retry. No upstream header can make a permanent failure (authentication, quota, configuration, unusable output) retryable. A retry is only started if its wait plus 1 s still fits the deadline.

| Category | Detected as | Retried | Interpreter failure | Router failure |
|---|---|---|---|---|
| `rate_limit` | 429 (not quota) | yes | degrade | HTTP 503 |
| `timeout` | attempt timeout or deadline | yes, within budget | degrade | HTTP 503 |
| `network` | connection error | yes | degrade | HTTP 503 |
| `server` | 408, 5xx | yes | degrade | HTTP 503 |
| `quota` | 429 with `insufficient_quota` | no | turn fails | HTTP 500 |
| `authentication` | 401, 403 | no | turn fails | HTTP 500 |
| `configuration` | 400, 404, 422 (for example a wrong model name) | no | turn fails | HTTP 500 |
| `refusal`, `incomplete`, `invalid_output` | response arrived but is unusable, or parsing failed | no | degrade | HTTP 500 |
| `aborted`, `unknown` | anything else | no | turn fails | HTTP 500 |

- **Interpreter degradation.** If the interpreter fails in a "degrade" category, the turn continues as if it had answered `UNCLEAR`: nothing it could have proposed is used, the parser's guesses for numbers inside sentences and all ambiguous candidates are dropped, and only values the parser validated on its own (for example labelled ones) are kept. The reply starts with a fixed notice and then asks for what is still missing. Because a cancellation, a correction or a go-ahead may be hidden in the unresolved message, **that turn performs no authentication and no business operation**. If everything needed is present afterwards, the workflow goes on hold ("Ich habe noch nichts geändert …"), and only an explicit go-ahead ("jetzt ändern") on a later turn authenticates and executes. Other categories fail the turn, so a wrong API key or model name stays visible.
- **Router failure** cannot degrade, because there is no intent without it. Transient categories return HTTP 503 with a fixed German message; everything else keeps the generic 500. In both cases nothing is stored: state and history are as before, and the client can resend the message.
- **Cost.** A request that times out or is reset may still run, and be billed, upstream, and a retry adds another request. 429 and 5xx rejections are normally not billed. Each request is bounded by `max_output_tokens` (1024), and the budget limits the number of retries.

## Conversation state and context

The server issues the `conversationId`. Unknown or malformed IDs start a new conversation, and client-chosen IDs are never adopted. Each conversation stores two separate things:

| | Workflow state | Conversation history |
|---|---|---|
| Role | What the system believes and may act on | Helps interpret the next message |
| Content | Requested amount, credentials until the authentication attempt, authenticated customer ID, failed attempts, execution-hold flag, `operationId` | Last 6 messages (3 exchanges) with **digits masked as `#`** |
| Written by | Workflow code only | Server, after each successful turn |
| Read by | Workflow code | Workflow interpreter, as untrusted context |

> Conversation context helps determine what the user means; workflow state determines what the system believes and may execute.

- **Narrow model view:** the interpreter receives `toWorkflowContext`: the slot being asked for, the requested amount, which credentials are collected (names only, never values), whether the customer is authenticated, and the masked history. The masked history can never supply a Kundennummer, PLZ or amount.
- **State is saved only after a successful turn.** On an error the previous state and history stay, so a retried request behaves like the first attempt.
- **After a workflow ends**, state returns to idle and the bounded history stays. The entry router never sees the history.

## Observability

The backend writes one JSON line per event, correlated by three IDs:

| ID | Scope | Use |
|---|---|---|
| `requestId` | One HTTP request | On every line; returned as `X-Request-Id` |
| `conversationId` | One conversation | Groups the requests of a conversation |
| `operationId` | One change workflow | Idempotency key; follows a change across turns |

Events include `chat.request`, `chat.response`, `chat.error` (with the LLM failure category), `conversation.route`, `llm.request`, `llm.retry`, `workflow.started`, `workflow.interpretation`, `workflow.interpretation_unavailable`, `workflow.interrupted`, `workflow.slot_collected`, `workflow.slot_rejected`, `workflow.candidate_discarded`, `workflow.amount_updated`, `authentication.result`, `abschlag.validation` and `workflow.completed`. Only primitive values can be logged, which keeps whole objects out of the logs by construction. See [security](security.md) for what is never logged.

- **`llm.request`** is logged once per LLM call with the final, semantic outcome: `component`, `model`, `outcome`, `category`, `attempts`, `latencyMs`, `status`, token counts and the OpenAI request ID. A refusal, an incomplete response or unparsable output is logged as an error with its category, not as a success. `llm.retry` is logged for each retried attempt.
- **Token counts are what the returned response reports.** Failed or timed-out attempts report none, so the numbers are observed usage, not the total billed across attempts.

## Known limitations

This is a demonstration project, not a production system.

- **German only:** reply texts, the parser's patterns and the prompts' examples are German.
- **In-memory state:** conversations, scheduled changes and idempotency records are lost on restart, are not shared between instances, and conversations never expire.
- **No transactions or locking:** concurrent requests for the same conversation or customer are not serialised, and "read pending, decide, apply" is not atomic.
- **Scheduled changes never take effect:** nothing makes a scheduled amount current, and customer data is two static fictional fixtures.
- **Callbacks are recorded in memory only,** with no CRM or ticketing integration.
- **"At most one change per quarter" is not enforced:** the data has no change history, so the rule is not invented. The FAQ only states it.
- **OpenAI failures:** transient ones are retried within the turn budget, but a router failure still ends the turn with an error (HTTP 503 or 500). The 503 response has no `Retry-After` header. A timed-out request may still be billed upstream, and a client disconnect does not cancel the turn. Worst case, a turn waits about `OPENAI_TOTAL_TIMEOUT_MS` (20 s by default) for the LLM, not per call. The real API's error behaviour (429, 5xx, timeouts), the refusal response shape and the availability of token usage are taken from the SDK's types and covered by mocked tests only; they have not been observed against the live API.
- **Parser coverage:** amounts in words ("neunzig") and thousands separators ("1.200") are not parsed, so the agent asks again. Relative changes ("um 10 Euro senken") are rejected on purpose. A message that mixes a FAQ question with a labelled value is handled as the value only.
- Security-related limitations (authentication strength, rate limiting, exposure) are in [security](security.md).
