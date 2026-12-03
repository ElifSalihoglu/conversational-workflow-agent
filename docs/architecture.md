# Architecture

The principle behind every design choice: **the LLM proposes, code authorizes.** The model interprets German free text. Deterministic TypeScript validates what the model proposes, makes every decision, changes state, performs side effects and writes the replies, except for two kinds of [generated text](#request-flow) that can trigger nothing.

See also: [workflow](workflow.md), [knowledge and RAG](rag.md), [security](security.md), [evaluation](evaluation.md).

## Request flow

```mermaid
flowchart TD
    UI["React frontend<br/>(frontend/)"] -->|"POST /api/chat<br/>{ message, conversationId }"| API["HTTP API<br/>src/server"]
    API <-->|"state + memory<br/>per conversationId"| Store[("Conversation store<br/>memory or PostgreSQL")]
    API --> Orch["Orchestrator<br/>src/app/chat.ts"]

    Orch -->|"exact small talk"| Fixed["Fixed reply"]
    Orch -->|"no active workflow"| Router["Entry router (LLM)<br/>FAQ · DOCUMENT_QUESTION · CHANGE_ABSCHLAG · SCHEDULE_CALLBACK · GENERAL · UNSUPPORTED · UNCLEAR"]
    Orch -->|"active workflow"| WF["Active workflow<br/>engine + definition<br/>src/workflow, src/app/*Workflow.ts"]

    Router -->|"faqId"| FAQ["Approved FAQ catalog"]
    Router -->|"workflow intent"| WF
    Router -.->|"DOCUMENT_QUESTION"| Docs["Document answers (RAG)<br/>disabled: fixed fallback"]
    Interp -.->|"DOCUMENT_QUESTION"| Docs
    Router -->|"GENERAL"| Gen["General conversation (LLM)<br/>no tools, no state, sanitized input"]
    Interp -.->|"GENERAL"| Gen
    Gen --> Guard["Output guard<br/>fixed fallback on failure"]
    WF -->|"unresolved message only"| Interp["Workflow interpreter (LLM)<br/>proposal only"]
    Interp -.->|"validated candidates"| WF

    WF -->|"authenticated, slots complete, not on hold"| Op["Business operation<br/>(Abschlag: src/app/abschlagChange.ts)"]
    Op --> Rules["authenticateCustomer<br/>isAbschlagChangeAllowed"]
    Op --> Svc["Workflow services<br/>AbschlagService · CallbackService<br/>idempotent per operationId"]
    WF -->|"callback: same gate"| Svc
```

For each message the orchestrator (`src/app/chat.ts`) works in this order:

1. A message that is **exactly** a small-talk phrase ("Hallo", "Danke") gets a fixed reply with no LLM call. During a workflow it only repeats the pending prompt.
2. With an **active workflow**, the workflow handles the message from its state. The entry router is not called.
3. Otherwise the **entry router** (LLM) proposes `FAQ`, `DOCUMENT_QUESTION`, `CHANGE_ABSCHLAG`, `SCHEDULE_CALLBACK`, `GENERAL`, `UNSUPPORTED` or `UNCLEAR`, and code decides what happens.

Every reply is an approved FAQ answer or a fixed template (`src/app/workflowMessages.ts`, `src/data/faq.ts`), with two exceptions. A **document answer** (only with RAG enabled, which is not possible yet) is generated from retrieved passages, with citations and code-appended notices ([pipeline](rag.md#pipeline)). The answer to a **general conversation** turn (casual chat or a general educational question) is generated text. It is produced by a separate component with no tools, no workflow state and no customer data, passes an output guard, and is never interpreted as a command. A general question inside a workflow is answered and followed by the fixed "what is still needed" prompt; the workflow state is untouched.

### Streaming

A client that sends `Accept: application/x-ndjson` to `POST /api/chat` gets generated answers (general conversation and document answers) previewed while they are written. Without the header nothing changes. The frontend sends it.

- **Only generation streams.** The response becomes NDJSON with the first preview. A turn without one (workflows, FAQs, fixed replies, rejected requests) is answered with the same JSON body and status as without the header.
- **Events** (`ChatStreamEvent` in the contract): `draft` (the checked answer so far, replacing the previous draft), then `final` (the usual response body) or `error`. Only `final` is the result; a client drops the draft on anything else.
- **A draft contains finished sentences only,** read from the structured output after its `outcome` allows an answer. A general draft must pass the output guard. A document draft needs valid citation ids, which the schema orders before the text, carries the same provenance notices and passes the credential-request guard.
- **The complete output is validated as before** (schema, status, citations, guards), and state and memory are saved before `final`. A draft can therefore be replaced by a fallback, or voided by an error. A retried attempt rewrites it.
- **The turn is unchanged otherwise:** same lock, limits and deadline. `final` follows a due summarization, so it can trail the last draft by seconds.

## Modules and dependency direction

Each arrow means "imports from".

| Module | Responsibility | Depends on |
|---|---|---|
| `src/contract/chatApi.ts` | HTTP response types shared by backend and frontend. Types only; the single definition of the slot names and small-talk categories | the FAQ id type from `domain/faq` |
| `src/app/workflowMessages.ts` | Fixed German reply templates | nothing |
| `src/app/slots.ts` | Deterministic parsing of amounts and credentials (labelled and bare values, corrections, relative-amount phrases) | `contract`, `domain`, `workflow/credentials.ts` (label patterns) |
| `src/app/slotCollection.ts` | Combines candidates from parser, router and interpreter, reclassifies credentials, validates and merges them into the next workflow state. Never replies, authenticates or executes | state, domain rules, `slots.ts` |
| `src/workflow/types.ts` | The shared contracts: `WorkflowBase` and `AuthenticatedBase`, the `WorkflowStates` map (the one line to add per workflow), `WorkflowDefinition`, `InterpreterSpec`, `ChatTurn`. Types only, plus the idle state. Names concrete workflows only as state types | state types (type-only), `llm/` types |
| `src/workflow/credentials.ts` | Shared, optional-per-workflow authentication: credential collection from interpreter proposals, merging, reclassification, the authentication step and the lockout. Takes the credential state, never a workflow; reply texts stay with the workflow | customer data |
| `src/workflow/engine.ts`, `src/workflow/cues.ts` | The conversation protocol every workflow shares (start, cancel, hold, resume, interruptions, interpreter degradation) and the deterministic cancel and execution cues. No concrete workflow is named | `types.ts`, shared reply texts, `llm/` types |
| `src/workflow/registry.ts`, `src/app/workflows.ts` | One handler per workflow type (definition bound to the engine and its services). The orchestrator and server dispatch through it, and a routed intent without a handler gets the fixed fallback. `app/workflows.ts` is the only place that names the concrete workflows | `engine.ts`, workflow definitions |
| `src/app/callbackWorkflow.ts`, `callbackService.ts`, `callbackInterpreter.ts`, `callbackMessages.ts`, `src/domain/callback.ts` | The `SCHEDULE_CALLBACK` workflow: topic (Abschlag, Rechnung, Tarif) and time window (vormittags, nachmittags) as enum slots, shared authentication, one idempotent callback per `operationId`. Model-proposed topic and window values count only if the message names them | `workflow/` layer, `slots.ts` (credential parsing) |
| `src/app/abschlagWorkflow.ts`, `abschlagInterpreter.ts` | The Abschlag `WorkflowDefinition`: parsing, slot merging, authentication, the business operation and the replies, plus the legacy entry points `startChangeAbschlag`, `continueChangeAbschlag` and `remindChangeAbschlag`. `abschlagInterpreter.ts` is its interpreter spec | `workflow/`, `slotCollection.ts`, `abschlagChange.ts` |
| `src/app/abschlagChange.ts` | The business operation: authentication check, authoritative current amount, ±30 % rule, one side effect. No LLM, no conversation, no reply text | `data`, `domain`, `AbschlagService` |
| `src/app/abschlagService.ts` | Side-effect boundary with idempotency per `operationId`: the interface and its in-memory implementation | nothing |
| `src/db/` | [Persistence](#persistence): migration runner, PostgreSQL conversation store and workflow services | `pg`, the service and store interfaces |
| `src/llm/reliability.ts` | `OPENAI_*` timeout and retry settings, failure classification, the bounded retry loop with its deadline, and the per-turn LLM context | `openai` (error classes), logger type |
| `src/llm/openai.ts` | OpenAI client (SDK retries off), `OPENAI_MODEL`, and the structured-output request the LLM components make, plain or streamed, run under `reliability.ts` (`streaming.ts` reads the partial output) | `openai`, `zod`, `reliability.ts` |
| `src/llm/router.ts`, `src/llm/workflowInterpreter.ts`, `src/llm/conversation.ts`, `src/llm/summarizer.ts` | Prompt, schema and normalisation of one LLM component each, with their own error class. `conversation.ts` is the general conversation generator, `summarizer.ts` the rolling-summary component | `llm/openai.ts`, FAQ catalog (router and interpreter only) |
| `src/app/generalConversation.ts` | One general turn: sanitize, account-specific check, generate, output guard, fixed fallback. Never touches workflow state | `conversationGuard.ts`, `conversation/sanitize.ts`, `llm/conversation.ts` |
| `src/app/knowledgeService.ts` | The one source of informational answers: verbatim FAQs and document answers, their deadline, fallbacks and the credential-request guard. Never sees or changes workflow state | `data`, `rag` (answer types), `llm/reliability.ts`, `conversationGuard.ts` |
| `src/rag/` | Knowledge base loading, provenance, chunking, embeddings, PostgreSQL store, ingestion and pruning, hybrid retrieval, grounded generation; `runtime.ts` composes them ([details](rag.md)) | `llm/`, `conversation/sanitize.ts`, `contract` (citation type) |
| `src/app/conversationGuard.ts` | Narrow phrase checks: account/provider-specific wording, replies that solicit credentials or speak for the provider, resume cue, transactional signal in a general message | `slots.ts` |
| `src/conversation/` | Workflow state types (Abschlag, callback), bounded redacted history and general context, context selection with token budgets (`history.ts`), rolling summary logic (`summarization.ts`), redaction (`sanitize.ts`), conversation store | `contract`, `llm/` types |
| `src/observability/logger.ts` | JSON event logger restricted to primitive values | nothing |
| `src/server/` | HTTP API, request validation, request/conversation/operation correlation. Creates the services and the registry once | everything above |
| `src/app/testing/conversation.ts` | Test-only harness (not part of the runtime): runs a conversation through `handleChatMessage` like the server does and records calls, events and effects; only the LLM components are faked | the orchestrator |

The frontend imports the contract as types only (`frontend/src/api.ts`), so nothing from the backend is bundled, and it keeps validating each response at runtime. Its Vite proxy forwards `/api` to `127.0.0.1:3000`.

## Workflow layer

A workflow is a `WorkflowDefinition` (`src/workflow/types.ts`). The engine (`src/workflow/engine.ts`) runs the shared conversation protocol around it and names no concrete workflow.

- **The engine owns** starting, cancel phrases, execution-hold and release cues, resume, interruptions (FAQ, document, unsupported, general, mixed intent) and the degradation of a failed interpreter. It never authenticates or executes.
- **The definition owns** parsing, slot merging, validation, authentication (optional, through the shared `workflow/credentials.ts`), execution through its own idempotent service, its fixed replies (including `replies.cancelled`, `resumed` and `mixedIntent`) and its interpreter spec.
- **One execution gate:** a workflow executes only if the customer is authenticated, all slots are present, it is not on hold and the turn is resolved (no `interpretationUnavailable`, no `ambiguityUnresolved`), and then at most once per `operationId`.
- **Registry:** `WorkflowRegistry` has one entry per key of `WorkflowStates`, so a missing handler does not compile. The orchestrator and the server dispatch through it. A routed intent without a handler gets the fixed fallback and logs `conversation.route_unregistered`.
- **Dynamic interpreter schemas:** `buildInterpreterSchema` and `buildInstructions` build the strict output schema and the prompt from the active workflow's `InterpreterSpec`: `kind`, `faqId`, then the workflow's own fields (string, number or enum). Model values are narrowed to the declared fields and types, and the workflow still checks them against the message. For Abschlag the request was verified byte-identical when this was introduced.
- **Boundaries are tested** (`workflowIntegration.test.ts`): the engine, registry, shared credentials, cues, shared interpreter and `chat.ts` import no concrete workflow module.
- **Adding a workflow:** see [workflow](workflow.md#adding-a-workflow).

## LLM integration

The components below, the rolling summarizer and the [document answer generator](rag.md#pipeline) all use the OpenAI Responses API with structured outputs (strict JSON schema, parsed and validated with Zod) and low reasoning effort. RAG also calls the embeddings API.

| Component | When it runs | What it may return |
|---|---|---|
| Entry router (`router.ts`) | A non-small-talk message while no workflow is active | Intent (`FAQ`, `DOCUMENT_QUESTION`, `CHANGE_ABSCHLAG`, `SCHEDULE_CALLBACK`, `GENERAL`, `UNSUPPORTED`, `UNCLEAR`), FAQ id, candidate amount |
| Workflow interpreter (`workflowInterpreter.ts`) | Inside a workflow, only when the parser cannot resolve the message. One shared interpreter: the active workflow's definition supplies its prompt sections and the fields (string, number or enum) of the strict output schema (Abschlag: `app/abschlagInterpreter.ts`) | `SLOT_VALUES` (the workflow's fields), `FAQ`, `DOCUMENT_QUESTION`, `CANCEL`, `GENERAL`, `UNSUPPORTED`, `UNCLEAR` |
| General conversation (`conversation.ts`) | After the router or interpreter said `GENERAL` | `ANSWER` with text, or `DECLINE` (output budget 700 tokens) |

**Routing boundaries.** `GENERAL` is casual conversation or general educational knowledge that needs no facts about this provider or the customer's account (how solar panels work, what a heat pump is). Questions about the provider, its policies, prices or tariffs, or the customer's own contract, bill or Abschlag are never `GENERAL`: they are `FAQ` when an approved answer applies, `DOCUMENT_QUESTION` for other informational questions about the provider, and otherwise `UNSUPPORTED`. While RAG is disabled, both of the latter get the fixed "keine Information" reply. There is no topic keyword blocklist. The model decides, and code adds three narrow checks: a phrase check for clearly account/provider-specific wording (possessive plus account noun, "Ihre Tarife"), the generator's own `DECLINE`, and an output guard that discards replies that ask for credentials or speak for the provider ("wir bieten", "Ihr Abschlag …"). Each ends in the same fixed fallback.

**Mixed and unclear messages are clarified, not guessed.** `UNCLEAR` (router) and a `GENERAL` message that also carries a change request or labelled credentials get a fixed clarification and nothing else happens: no answer, no workflow start, no value applied. Inside a workflow, explicit values (labelled, not merely guessed from the awaited slot) next to a general question get the same clarification plus the resume prompt.

**General conversation failures.** The turn degrades like the interpreter does: transient and message-specific categories (timeout, deadline, rate limit, network, server, refusal, incomplete, invalid output) give a fixed notice (HTTP 200, state unchanged, nothing remembered). Credential, quota, configuration and unknown failures fail the turn.

- **Configuration:** `OPENAI_API_KEY` is required for anything that calls the model. The other variables are optional, and unset or blank means the default:

  | Variable | Default | Valid range | Meaning |
  |---|---|---|---|
  | `OPENAI_MODEL` | `gpt-5.4-mini` | any model name | Model for the router, the interpreter and the eval commands |
  | `OPENAI_TIMEOUT_MS` | `10000` | 1 000 – 120 000 | Timeout of one attempt |
  | `OPENAI_TOTAL_TIMEOUT_MS` | `20000` | 1 000 – 300 000, at least the attempt timeout | Time budget shared by all LLM calls (and retries) of one chat turn |
  | `OPENAI_MAX_ATTEMPTS` | `3` | 1 – 5 | Attempts per call, first try included; 1 disables retries |

  An invalid value stops the server at start-up with a message naming the variable. The `RAG_*` variables are listed in [knowledge and RAG](rag.md#configuration).
- **Shared plumbing:** `src/llm/openai.ts` holds one lazily created client and the request call. Prompts, schemas and the interpretation of the result stay in each component. Each component keeps its own error class (`RouterError`, `WorkflowInterpreterError`), messages and `cause` chain, which the server logs as type names and upstream status only.
- **FAQ grounding:** a FAQ id is only a key into the catalog. It is allowed only if the approved answer directly answers the question; similar topics and individual or future amounts do not qualify. Everything else gets the fixed fallback "Dazu finde ich in den vorliegenden FAQ keine Information." plus what the agent can do. Both prompts are built from `src/data/faq.ts`, so changing the catalog changes the prompts and the evaluation should be re-run.
- **Output handling:** inconsistent output resolves to the safe side (`FAQ` without an id becomes `UNSUPPORTED`, `SLOT_VALUES` without a value becomes `UNCLEAR`). A failed LLM call never changes the stored state: the turn either degrades (interpreter only, see below) or fails, and nothing is saved for a failed turn.
- **Call count:** the router runs for every non-small-talk message while no workflow is active; the interpreter only for workflow messages the parser cannot resolve; the generator only after a `GENERAL` decision, so a general turn costs two calls (router or interpreter, then generator) under the one shared turn deadline. Small talk, cancel and hold phrases, resume cues and simple slot values ("48213", "PLZ 50667", "auf 90 Euro") cost none.
- **Slot gate.** The parser's result is used without the interpreter only for unambiguous, state-appropriate input: a bare value, a labelled credential, or an amount that is tied to the change itself (the message names the Abschlag or a payment verb, carries a correction cue, or is just the amount, filler words and labelled credential phrases). The tie is checked per message, in one place (`amountHasChangeEvidence`), and a labelled credential never vouches for an amount: "Ein Solarpanel kostet 70 Euro, Kundennummer 48213" goes to the interpreter. A question, or an amount inside another topic ("Ein Solarpanel kostet 70 Euro"), also goes to the interpreter, and the parser's amount is dropped, so without the interpreter, or when it fails, such a number never updates a slot.
- **Interpreter values need the same tie.** `SLOT_VALUES` is a proposal: an amount must appear literally in the message **and** pass `amountHasChangeEvidence`, otherwise it is discarded (`not_about_change`). A Kundennummer or PLZ must appear literally and be named by its label, or answer the awaited slot in a statement that is not a question (`not_about_credential` otherwise).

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

**Limits.** The server also limits requests and failed authentications per client address and the number of turns running at once, answering 429 ([abuse limits](security.md#abuse-limits)).

**One turn per conversation.** The server takes an in-process lock on the `conversationId` before reading its record and releases it after the turn is saved or has failed. A request arriving in between is not queued: it gets HTTP 409 with `code: "conversation_busy"` and reads, changes and executes nothing. This includes a cancellation, which has to be sent again. Different conversations proceed independently.

The server issues the `conversationId`. Unknown or malformed IDs start a new conversation, and client-chosen IDs are never adopted. A conversation record (`src/conversation/store.ts`) holds five separate parts:

| Part | Content | Written by | Read by |
|---|---|---|---|
| `state` | The workflow's collected slots, credentials until the authentication attempt, authenticated customer ID, failed attempts, execution-hold flag, `operationId`. The only authoritative part | Workflow code only | Workflow code |
| `history` | Last 6 messages (3 exchanges) of **all** turns, redacted, remaining digits masked as `#` | Server, after each successful turn | Router and interpreter, as untrusted context |
| `chatContext` | Last 6 messages of **general turns only**, redacted; quantities and years are kept | Server, only after a shown generated answer | Generator |
| `pendingSummary` | General messages pushed out of `chatContext` that are not summarized yet: at most 6, complete exchanges | Server (eviction) | Generator |
| `summary` | Rolling recap of older general turns, at most 600 characters | Server, after a summarization | Generator only |

> Conversation context helps determine what the user means; workflow state determines what the system believes and may execute.

**Write.** After a successful turn, `server.ts` saves the new state, appends the exchange to the *stored* `history` and general memory (`appendGeneralMemory`, `src/conversation/summarization.ts`), and redacts everything kept again with the credentials of the previous **and** the resulting workflow state. Nothing is saved when a turn fails, so a retried request behaves like the first attempt; an operation applied before the failure is [recovered](#persistence), not repeated. Writes always build on the stored record, never on a selected view, so a context limit or budget can never truncate stored memory.

**Select.** `selectContext` (`src/conversation/history.ts`) is the one place that decides what each component sees. It redacts on read with the credentials known before the turn, cuts to the message limit, then to a token budget estimated as `ceil(chars / 3)` after redaction. It is pure: stored memory is never changed.

| Component | Receives | Messages | Budget (est. tokens) |
|---|---|---|---|
| Router | `history` | 6 | 300 |
| Interpreter | `history`, plus the workflow's own `contextFor` view (slot names and non-sensitive values, never credentials) | 6 | 300 |
| Generator | `summary`, `pendingSummary`, `chatContext` | 6 recent | 1200, shared |
| Parsers, validators, authentication, execution cues | nothing from memory | – | – |

- **Generator budget.** The summary is reserved first (at most about 200 tokens), recent messages get the rest, and pending messages are added last, newest first, and only if every recent message was kept whole, so there is no gap between pending and recent. An oversized newest message is cut with "…" rather than dropped. Dropping oldest first can still leave a gap between the summary and the recent messages when the budget is tight.
- **Budgets bound the memory part of a request only**, not the prompt, the current message or the workflow context. Counts, estimated tokens and dropped messages are logged as `chat.context`, never content.
- **Workflow isolation.** Memory is untrusted context. No parser, validator, authentication step or execution cue reads it, a stored summary reaches the generator only, and a hostile history or summary cannot authenticate or change state. What is removed from what the model sees, and why: [security](security.md#what-the-general-conversation-model-receives).
- **Narrow interpreter view.** The interpreter receives the slot being asked for, the workflow's non-sensitive slot values, which credentials are collected (names only) and the masked history. The masked history can never supply a Kundennummer, PLZ or amount.

**Rolling summary** (`src/conversation/summarization.ts`, LLM call in `src/llm/summarizer.ts`, built on the shared request and reliability layer):

- **Trigger.** Each general turn that shows an answer may push the oldest messages out of `chatContext` into `pendingSummary`. When 6 messages (3 exchanges) are waiting, the summarizer merges them with the previous summary into a new one of at most 600 characters. Its input is redacted; its output is redacted, passed through the same output guard as generated answers and cut to 600 characters before it is stored.
- **Deadline.** It runs inline after the answer, inside the turn's shared deadline, and is skipped when less than 3 s of it is left.
- **Failure.** Any error, rejected output or skip leaves `summary` and `pendingSummary` unchanged. Pending messages are capped at 6, dropping the oldest complete exchange on overflow, and the next eligible general turn tries again. A summarizer failure never fails the turn (even a configuration or quota error; it is logged). The `conversation.summary` event records outcome, failure category and counts only.
- **Default.** The real summarizer is wired only together with the real generator; a custom generator (every test double) gets none unless one is passed.

**After a workflow ends**, state returns to idle and the bounded memory stays. Memory belongs to the conversation and ends when it [expires](#sessions-and-lifecycle) (without a database, also with the process): there is no long-term memory.

## Persistence

With `DATABASE_URL` set (whether or not RAG is enabled) the server keeps conversations and operations in PostgreSQL; without it, in memory, which the unit tests use. A configured database that cannot be reached stops the start. The `storage.config` event says which is active.

**Migrations** (`src/db/migrate.ts`): the files in `db/migrations/` are applied once each, in name order, in one transaction under an advisory lock, and recorded in `schema_migrations`. The server runs them at start, ingestion before writing. An applied file is never edited; there are no down migrations.

| Table | Content |
|---|---|
| `conversations` | `state`, `history`, `chat_context`, `pending_summary` (JSON), `summary`, timestamps |
| `operations` | `operation_id` (key), `kind`, `customer_id`, `request`: the idempotency record |
| `scheduled_changes` | One pending Abschlag per customer, with the operation that set it |
| `callbacks` | Employee and scheduled callbacks, one per operation |
| `rag_chunks` | The [RAG](rag.md) chunk store |

- **Atomic operations.** The operation record and its effect are written in one transaction. A retry with the same id has no second effect; a different request under that id is rejected.
- **Credentials.** Collected, unauthenticated Kundennummer and PLZ are never written; the process holds them in memory. After a restart the workflow asks for them again. A completed authentication (the customer id, which is the Kundennummer) and the failed-attempt count are restored, so a held workflow can still be released.
- **Saving fails after an operation.** The conversation is saved after the operation, in a separate write. If that fails, the customer still receives the result. On the next turn of a workflow that is still stored as active, the server looks up its `operationId`; if the operation exists, it reports it, ends the workflow and does not act on that message, so nothing can falsely cancel or change it (`workflow.recovered`, `chat.save_failed`).
- **Not covered:** if the first turn of a new conversation both starts and executes a workflow and then fails to save, or the process dies before replying, the client may never learn the conversation id. Sending the request again creates a new operation.

## Sessions and lifecycle

- **Idle timeout.** A conversation that has not been saved for 30 minutes (`CONVERSATION_IDLE_TIMEOUT_MS`, the same for both stores) is gone, with its workflow, authentication, collected credentials and memory. Every saved turn starts the time again; rejected and failed turns do not. There is no absolute maximum age.
- **After expiry** the next message starts a new conversation under a new id, and the response reports `account: { verified: false }`. The same happens for any unknown id.
- **Cleanup** has no background worker. Expired records are never returned, and are deleted while another conversation is saved, at most once a minute. Without traffic they stay stored until the next save. Applied operations, scheduled changes and callbacks are never deleted.
- **Health.** `GET /health` answers 200 `{ "status": "ok" }`. With a database it also checks that the schema can be queried (`"database": "ok"`), and answers 503 if that fails or takes more than 3 s. It is not rate-limited and says nothing about OpenAI.
- **Shutdown** (`src/server/shutdown.ts`). On `SIGINT` or `SIGTERM` the server stops accepting requests, waits for running turns (also those whose client has gone), closes the database pools and exits. After 30 s it gives up and exits with code 1; a second signal exits at once. Windows delivers Ctrl+C as `SIGINT`, but a forced process kill cannot be intercepted.

## Local setup

`docker-compose.yml` runs PostgreSQL alone by default, and with the `app` profile also the backend and the frontend ([commands](../README.md#docker-compose)). Both images come from the `Dockerfile`; the frontend container serves the build with `vite preview`, which forwards `/api` to the backend. All ports are published on `127.0.0.1` only. This is a local demo, not a deployment: no TLS, reverse proxy or secret store.

| Variable | Default | Meaning |
|---|---|---|
| `HOST`, `PORT` | `127.0.0.1`, `3000` | Where the backend listens; Compose uses `0.0.0.0` inside the container |
| `ALLOWED_HOSTS` | – | Comma-separated `Host` names accepted besides the loopback names; Compose sets `backend` |
| `LLM_MODE` | `live` (Compose: `demo`) | `demo` replaces every OpenAI component (`src/server/llmMode.ts`): a phrase-based router starts the two workflows; no interpreter, general conversation or summarizer. An explicit `live` without `OPENAI_API_KEY` stops the start |

## Observability

The backend writes one JSON line per event, correlated by three IDs:

| ID | Scope | Use |
|---|---|---|
| `requestId` | One HTTP request | On every line; returned as `X-Request-Id` |
| `conversationId` | One conversation | Groups the requests of a conversation |
| `operationId` | One change workflow | Idempotency key; follows a change across turns |

Events include `chat.request`, `chat.response`, `chat.conversation_busy`, `chat.rate_limited`, `chat.server_busy`, `chat.auth_throttled`, `chat.error` (with the LLM failure category), `conversation.route`, `llm.request`, `llm.retry`, `workflow.started`, `workflow.interpretation`, `workflow.interpretation_unavailable`, `workflow.interrupted`, `workflow.resumed`, `conversation.general` (outcome, guard, redaction and context counts, latency; never text), `workflow.slot_collected`, `workflow.slot_rejected`, `workflow.candidate_discarded`, `workflow.amount_updated`, `authentication.result`, `abschlag.validation`, `conversation.route_unregistered`, `workflow.recovered`, `chat.save_failed` and `workflow.completed` (outcomes include `callback_scheduled`). Outside requests, and so without a `requestId`: `request.rejected` (refused headers), `storage.config`, `storage.unavailable`, `storage.cleanup_failed`, `health.unavailable`, `server.stopping`, `server.stopped` and `server.close_failed`. Document answering adds `rag.config`, `rag.retrieval`, `rag.retrieval_failed`, `rag.generation`, `llm.embedding`, `knowledge.unavailable` and `knowledge.blocked`. Only primitive values can be logged, which keeps whole objects out of the logs by construction. See [security](security.md) for what is never logged.

- **`llm.request`** is logged once per LLM call with the final, semantic outcome: `component`, `model`, `outcome`, `category`, `attempts`, `latencyMs`, `status`, token counts and the OpenAI request ID. A refusal, an incomplete response or unparsable output is logged as an error with its category, not as a success. `llm.retry` is logged for each retried attempt.
- **Token counts are what the returned response reports.** Failed or timed-out attempts report none, so the numbers are observed usage, not the total billed across attempts.

## Known limitations

This is a local demonstration project, not a production system: one Node process on `127.0.0.1`, optionally with the local PostgreSQL container.

- **Demo mode is narrow:** it recognises only a few phrasings that start a workflow, answers no FAQ, and without the interpreter asks again for anything the parser cannot read.
- **German only:** reply texts, the parser's patterns and the prompts' examples are German.
- **State:** without `DATABASE_URL`, conversations, operations and idempotency records are lost on restart. With it they are [persisted](#persistence); operations are kept for ever, and only one server instance is supported (locks, limits and partly collected credentials are per process).
- **Locking is per conversation and per process.** Only the write of an operation with its record is a transaction. Different conversations for the same customer are not serialised, "read pending, decide, apply" is not atomic, and several server instances would not share the lock. The summarizer call runs before the record is saved and can take seconds, during which the conversation stays locked.
- **Duplicates and retries:** a request that starts and executes a workflow in a new conversation can create a second operation if its response is lost and it is sent again ([persistence](#persistence)). After a restart with only one credential collected, both are gone, so a bare number sent next may be read as the other one.
- **Streaming:** previews are sentence-sized and can be withdrawn by the final result. Against the live API only a brief manual run of general turns has completed (2026-12-03); failures mid-stream are covered by fakes. The frontend has no way to stop a turn.
- **Scheduled changes never take effect:** nothing makes a scheduled amount current, and customer data is two static fictional fixtures.
- **Callbacks are only recorded,** with no CRM or ticketing integration: both the employee callback of the Abschlag workflow and the scheduled callbacks of `SCHEDULE_CALLBACK`. Idempotency lives in the services, so they must be created once and outlive the conversations. The server does this, and `createWorkflowRegistry` requires them.
- **Live routing was measured only on a small set:** callback routing and one callback conversation per split were part of the [final evaluation](evaluation.md#final-evaluation); the callback interpreter has little coverage there.
- **RAG is disabled:** its one evaluation missed the answer-correctness target, and no relevance gate is configured ([evaluation](rag.md#evaluation)).
- **"At most one change per quarter" is not enforced:** the data has no change history, so the rule is not invented. The FAQ only states it.
- **OpenAI failures:** transient ones are retried within the turn budget, but a router failure still ends the turn with an error (HTTP 503 or 500). The 503 response has no `Retry-After` header. A timed-out request may still be billed upstream, and a client disconnect does not cancel the turn. Worst case, a turn waits about `OPENAI_TOTAL_TIMEOUT_MS` (20 s by default) for the LLM, not per call. The real API's error behaviour (429, 5xx, timeouts), the refusal response shape and the availability of token usage are taken from the SDK's types and covered by mocked tests only; they have not been observed against the live API.
- **Parser coverage:** amounts in words ("neunzig") and thousands separators ("1.200") are not parsed, so the agent asks again. Relative changes ("um 10 Euro senken") are rejected on purpose. A message that mixes a FAQ question with a labelled value is handled as the value only.
- **General conversation:** the router and interpreter decide whether a question is general or provider-specific, and the checks behind them are phrase-based heuristics, so a provider-specific question phrased unusually can reach the generator, and an unusual general question can be declined. Redaction does not recognise a short unlabelled number (for example a 3-digit customer number written without a label) in a general message. The generator's quality and its adherence to the boundaries are unmeasured against the real model. Generated replies follow the customer's language while fixed texts are German.
- **Conversation memory:**
  - *Repeated summarizer failures:* after a failure or rejection the pending messages stay at 6, so every later general turn retries the summarizer inline. During an outage or a repeated rejection by the output guard that is one more paid call per general turn and up to the rest of the turn deadline of added latency, with no backoff or failure counter. If summarization is skipped for time again and again, the oldest pending exchanges are eventually dropped (each skip is logged).
  - *Summary quality is barely measured:* a few live cases only, one of which carried an injected rule into the summary ([evaluation](evaluation.md#final-evaluation)). Output over 600 characters is cut, possibly mid-sentence. Injected instructions in a general message can persist in the summary beyond the 6-message window; the effect is limited to the generator's text, which still passes the output guard, and the summary never reaches routing or workflow code.
  - *Views can have gaps:* with a tight budget the generator can miss pending or older recent messages while the summary stays. Storage keeps everything.
  - *Budgets are estimates* (`chars / 3`, no tokenizer) for the memory part only.
  - *Coverage gaps:* see [evaluation](evaluation.md#what-is-verified-and-what-is-not).
- Security-related limitations (authentication strength, rate limiting, exposure) are in [security](security.md).
