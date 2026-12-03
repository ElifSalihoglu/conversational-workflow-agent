# Workflows

Two workflows run on one engine, registry and shared authentication: changing the monthly advance payment (*Abschlag*, most of this page) and [scheduling a callback](#second-workflow-schedule-a-callback). Both are deterministic and slot-based. The LLM only helps with messages the parser cannot resolve and can never authenticate, approve or execute. See [architecture](architecture.md) for the module layout and the [workflow layer](architecture.md#workflow-layer).

The Abschlag workflow lives in `src/app/abschlagWorkflow.ts`, `slotCollection.ts`, `slots.ts` and `abschlagChange.ts`.

## Illustrative conversation

Hand-written, not a recording. Customer `48213` has a current Abschlag of 80 €.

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

| Turn | Handled by | Effect on state |
|---|---|---|
| 1 | Entry router (LLM) → `CHANGE_ABSCHLAG`, amount 90 | Workflow started, amount collected |
| 2 | Workflow interpreter (LLM) → `FAQ` | Approved answer; workflow unchanged |
| 3–4 | Deterministic parser | Authentication, ±30 % check, change scheduled |

## Flow

```text
change request
     ↓
collect amount, Kundennummer, PLZ (any order, validated as they arrive)
     ↓
authenticateCustomer(kundennummer, plz)      ── fail → generic retry (max. 3 attempts)
     ↓
executeAuthenticatedAbschlagChange
     ↓
read authoritative current Abschlag from customer data
     ↓
no change pending and requested == current?  ── yes → no_change, no side effect
     ↓
isAbschlagChangeAllowed(current, requested)
    ↙                         ↘
 within ±30 %              outside ±30 %
 change_scheduled          employee_callback
```

Every turn runs: extract candidates → verify and validate → merge into state → authenticate once both credentials are present → decide once authenticated and an amount is known → at most one side effect through `AbschlagService`.

## Collecting values

- **Parser first.** Simple values ("90 Euro", "48213", "PLZ 50667"), labelled values anywhere in a message, cancel phrases and execution-hold cues are handled by `slots.ts` and `workflow/cues.ts` alone.
- **Interpreter second.** A message with no value, ambiguous numbers, or a number inside a sentence that may not answer the question goes to the workflow interpreter. Its output is a proposal: amounts and credentials are used only if they appear literally in the current message, and they then pass the same validation as parser values. Conflicting proposals (one number as both amount and credential) are discarded.
- **Credentials are transient.** They are held only until the authentication attempt, then replaced by the customer ID (success) or cleared (failure). The interpreter can fill only *missing* credentials; a collected credential is replaced only by a labelled value ("Kundennummer 73904").
- **Corrections.** A new amount replaces the requested one and is confirmed back ("Der gewünschte Betrag ist jetzt 100 €."). The ±30 % rule runs once, on the final amount. "das war meine PLZ" moves a value to the other credential slot when it fits.
- **Relative amounts** ("um 10 Euro senken", "20 % weniger") are rejected on purpose, and no source may turn the number into a target amount. The agent asks for the new absolute amount.
- **Invalid amounts** (zero, negative, more than two decimals, above 10 000 €) are asked for again, not escalated.

## Interruptions, cancel and hold

- **Interruptions** (a FAQ question, a [document question](rag.md#in-the-conversation), an unsupported question, small talk, a general question) leave the workflow unchanged. The agent answers, then asks for what is still missing. If a message has labelled values, they are kept and not dropped for a FAQ or unsupported question.
- **General topics and resumption.** A general question ("Wie funktionieren Solarpanels?") is answered by the general conversation component and followed by the fixed prompt for what is still missing. Nothing is cancelled, restarted, authenticated or executed, and numbers in it never fill a slot. A general question that comes with explicit workflow values is clarified instead ("bitte getrennt"). "Okay, machen wir weiter." (a whole-message resume cue) repeats the pending prompt without an LLM call; it is not a go-ahead and never releases an execution hold. Values given afterwards ("Kundennummer 48213") continue the workflow normally.
- **Cancel** ends the workflow without a side effect. Phrases such as "abbrechen" or "vergiss es" are matched deterministically on the whole message; the interpreter can also report `CANCEL` for free wording such as "doch nicht". It is the only transition model output can trigger directly, and it has no side effect.
- **Unavailable interpreter.** If a message needs the interpreter and it fails temporarily, the turn keeps only values the parser validated on its own, authenticates nothing and executes nothing (the message might hide a cancellation, a correction or a go-ahead), and says so. A workflow that is complete at that point goes on hold. See [reliability](architecture.md#reliability).
- **Execution hold.** "bitte noch nichts ändern" or "bitte noch warten" puts the workflow on hold: collection and authentication continue, but nothing runs until an explicit go-ahead such as "jetzt ändern". Only the regular expressions in `workflow/cues.ts` set or clear the hold, never the model, and a negated message is never a go-ahead.

## The business operation

`src/app/abschlagChange.ts` has no LLM, conversation or reply-text dependency.

- **Entry points:** `executeAbschlagChange` (Kundennummer, PLZ, amount, `operationId`) and `executeAuthenticatedAbschlagChange`, used by the chat workflow, which has already discarded the PLZ after authentication.
- **Results:** `authentication_failed`, `invalid_amount`, `no_change`, `change_scheduled`, `employee_callback`.
- **The current amount** always comes from customer data, never from the caller.

### Fictional demonstration customers

Defined in `src/data/customers.ts`; invented for this project.

| Kundennummer | PLZ | Current Abschlag | Allowed range (±30 %) |
|---|---|---|---|
| 48213 | 50667 | 80 € | 56 € – 104 € |
| 73904 | 70173 | 120 € | 84 € – 156 € |

- **Boundaries are inclusive and exact to the cent.** For customer 48213, 104 € is allowed and 104.01 € goes to a callback. The check uses integer cents, because euro percentages are inexact in floating point (`3 * 0.7 = 2.0999999999999996`).

### Current versus scheduled amount

An allowed change applies from the following month, so it is **scheduled** in `AbschlagService`; the current amount in the customer data is not overwritten (after 80 → 100: current 80, scheduled 100).

- The ±30 % rule always compares against the **current** amount. 80 → 104 followed by 104 → 130 therefore leads to a callback, and the limit cannot be exceeded in small steps.
- A later scheduled change replaces the earlier one.
- With a change pending, asking for the current amount is a real change back, not "no change". Otherwise a scheduled 90 € would silently take effect (`src/app/abschlagChange.test.ts`).

## Idempotency

Each workflow gets one `operationId` when it starts. State is saved only after a successful turn, so a retried final turn reuses the ID and `AbschlagService` applies the change once. Reusing an ID for a different request is rejected (`IdempotencyConflictError`). Without a database the idempotency records are in memory; with one they are written together with the effect ([persistence](architecture.md#persistence)).

## Second workflow: schedule a callback

`SCHEDULE_CALLBACK` (`src/app/callbackWorkflow.ts`) has the same lifecycle, shared authentication and execution gate as the Abschlag workflow: cancel, hold, resume, side questions and interpreter degradation all come from the engine. Hand-written illustration:

```text
Customer: Ich möchte einen Rückruf zum Tarif.
Agent:    Gerne, ich vereinbare einen Rückruf für Sie. Wann passt Ihnen ein Rückruf am besten: vormittags oder nachmittags?
Customer: nachmittags
Agent:    Bitte geben Sie Ihre Kundennummer an.
Customer: Kundennummer 48213, PLZ 50667
Agent:    Ihr Rückruf zum Thema Tarif ist für nachmittags vorgemerkt. Wir melden uns bei Ihnen.
```

- **Slots:** topic (Abschlag, Rechnung or Tarif) and time window (vormittags or nachmittags), then Kundennummer and PLZ. Topic and window are matched by keyword at the start of a word ("Abschlags", "am Vormittag"). Two different topics in one message are ambiguous and go to the interpreter. A question that mentions a topic ("Was kostet der Tarif?") does not set it.
- **Interpreter:** its own spec (`callbackInterpreter.ts`) with `topic` and `window` as enum fields. A value the model proposes is used only if the message itself names it, and never from a question.
- **Execution:** after authentication, with topic and window present and no hold, `CallbackService.scheduleCallback` registers one callback per `operationId`; the response type is `callback_scheduled`. It is recorded in memory or in PostgreSQL ([persistence](architecture.md#persistence)) and not sent anywhere.
- **Hold:** "bitte noch warten" holds it; "jetzt ausführen" releases it.

## Adding a workflow

The compiler lists most of what is missing once the state is added to `WorkflowStates`. Steps:

1. **State.** Define the state type on `WorkflowBase<"MY_WORKFLOW">`, or on `AuthenticatedBase<"MY_WORKFLOW">` if the workflow authenticates (authentication is optional), with its own slots. Add one line to `WorkflowStates` in `src/workflow/types.ts`. Add new slot names to `WorkflowSlot` in `src/contract/chatApi.ts`.
2. **Rules and service.** Put domain validation in `src/domain/`. Put the side effect behind its own service, idempotent per `operationId` (see `callbackService.ts`), and add it to `WorkflowServices` in `src/app/workflows.ts`.
3. **Interpreter spec.** Write an `InterpreterSpec` (see `callbackInterpreter.ts`): the situation line, the `SLOT_VALUES` and cancel descriptions, field notes, the fields (string, number or enum) and `toCandidates`. The shared interpreter builds the strict schema and prompt from it.
4. **Replies.** Fixed German templates only, plus the three `replies` the engine sends for you (cancelled, resumed, mixed intent).
5. **Definition.** Implement `WorkflowDefinition`: `create`, `parse`, `interpretationReason`, `hasExplicitValues`, `hasCandidates`, `awaiting`, `advance`, `pending`, `contextFor`, `secrets`, `logFields`. Use `workflow/credentials.ts` for collection, merging and the authentication step. In `advance`, execute only when the customer is authenticated, all slots are present, the workflow is not on hold and the turn is resolved (`interpretationUnavailable` and `ambiguityUnresolved` are false), and make exactly one call to your service. `contextFor` must never contain credential values, and `secrets` must list every value that must stay out of the general conversation model.
6. **Register.** Add the entry in `createWorkflowRegistry` (`src/app/workflows.ts`). Add the router intent in `src/llm/router.ts` (`INTENTS`, `RouteDecision`, `toRouteDecision` and the prompt lines). Add the response type to `src/contract/chatApi.ts` and its rendering to `frontend/src/useChat.ts`.
7. **Tests.** Use the shared harness `src/app/testing/conversation.ts`. `registry.test.ts` fails if the router intents and the registry disagree, and `workflowIntegration.test.ts` fails if the generic layer imports a concrete workflow. Cover what is specific to the workflow: collection, lockout, hold, a failing interpreter, grounding of model values and idempotency.
8. **Evaluate.** The router prompt changed, so re-run the paid evals (`npm run eval:faq`, `npm run eval:faq:hard`). They do not cover the new intent yet.
