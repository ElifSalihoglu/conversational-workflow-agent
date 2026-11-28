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
| `src/llm/openai.ts` | OpenAI client, `OPENAI_MODEL`, and the structured-output request both LLM components make | `openai`, `zod` |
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

- **Configuration:** the model defaults to `gpt-5.4-mini`. Set `OPENAI_MODEL` to change it for the router, the interpreter and the eval commands. A blank value means the default. `OPENAI_API_KEY` is required for anything that calls the model.
- **Shared plumbing:** `src/llm/openai.ts` holds one lazily created client and the request call. Prompts, schemas and the interpretation of the result stay in each component. Each component keeps its own error class (`RouterError`, `WorkflowInterpreterError`), messages and `cause` chain, which the server logs as type names and upstream status only.
- **FAQ grounding:** a FAQ id is only a key into the catalog. It is allowed only if the approved answer directly answers the question; similar topics and individual or future amounts do not qualify. Everything else gets the fixed fallback "Dazu finde ich in den vorliegenden FAQ keine Information." plus what the agent can do. Both prompts are built from `src/data/faq.ts`, so changing the catalog changes the prompts and the evaluation should be re-run.
- **Output handling:** inconsistent output resolves to the safe side (`FAQ` without an id becomes `UNSUPPORTED`, `SLOT_VALUES` without a value becomes `UNCLEAR`). API errors, refusals and malformed output raise an error; the customer gets a generic message and the stored state is unchanged.
- **Call count:** the router runs for every non-small-talk message while no workflow is active; the interpreter only for workflow messages the parser cannot resolve. In the tests, simple slot values ("48213", "PLZ 50667", "auf 90 Euro") never reach the interpreter.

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

Events include `chat.request`, `chat.response`, `chat.error`, `conversation.route`, `workflow.started`, `workflow.interpretation`, `workflow.interrupted`, `workflow.slot_collected`, `workflow.slot_rejected`, `workflow.candidate_discarded`, `workflow.amount_updated`, `authentication.result`, `abschlag.validation` and `workflow.completed`. Only primitive values can be logged, which keeps whole objects out of the logs by construction. See [security](security.md) for what is never logged.

## Known limitations

This is a demonstration project, not a production system.

- **German only:** reply texts, the parser's patterns and the prompts' examples are German.
- **In-memory state:** conversations, scheduled changes and idempotency records are lost on restart, are not shared between instances, and conversations never expire.
- **No transactions or locking:** concurrent requests for the same conversation or customer are not serialised, and "read pending, decide, apply" is not atomic.
- **Scheduled changes never take effect:** nothing makes a scheduled amount current, and customer data is two static fictional fixtures.
- **Callbacks are recorded in memory only,** with no CRM or ticketing integration.
- **"At most one change per quarter" is not enforced:** the data has no change history, so the rule is not invented. The FAQ only states it.
- **No application-level timeout or retry policy** for the OpenAI calls; the OpenAI SDK's defaults apply. An upstream error produces a generic error response.
- **Parser coverage:** amounts in words ("neunzig") and thousands separators ("1.200") are not parsed, so the agent asks again. Relative changes ("um 10 Euro senken") are rejected on purpose. A message that mixes a FAQ question with a labelled value is handled as the value only.
- Security-related limitations (authentication strength, rate limiting, exposure) are in [security](security.md).
