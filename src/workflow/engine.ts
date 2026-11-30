import { isResumeCue } from "../app/conversationGuard";
import { answerGeneral } from "../app/generalConversation";
import { WORKFLOW_MESSAGES } from "../app/workflowMessages";
import type { ConversationMessage } from "../conversation/history";
import { getFaqAnswer } from "../data/faq";
import { isDegradable, llmErrorCategory, type LlmCallContext } from "../llm/reliability";
import type { WorkflowContext, WorkflowInterpretation, WorkflowInterpreter } from "../llm/workflowInterpreter";
import { elapsedMs, type EventLogger } from "../observability/logger";
import {
  IDLE,
  type AnyWorkflow,
  type ChatTurn,
  type InterpretationReason,
  type WorkflowDefinition,
  type WorkflowDeps,
  type WorkflowStart,
} from "./types";
import { executionCue, isCancelRequest } from "./cues";

/*
 * The conversation protocol shared by all workflows: starting, cancelling,
 * execution holds and resuming, interruptions by side questions, and the
 * degradation of a failed interpretation.
 *
 * The engine knows no concrete workflow. A WorkflowDefinition supplies the
 * domain parts: parsing, slot handling, validation, execution and every
 * workflow-specific reply. Nothing here authenticates or executes; the
 * definition's `advance` does, and it is told when a turn must not
 * (interpretationUnavailable, ambiguityUnresolved).
 */

/** The values an interpreter proposes. One shape until interpreter schemas become workflow-specific. */
type InterpretedValues = Extract<WorkflowInterpretation, { kind: "SLOT_VALUES" }>["values"];

type Definition<W extends AnyWorkflow, Parsed, Services extends object> = WorkflowDefinition<
  W,
  InterpretedValues,
  Parsed,
  Services
>;

export type { Definition as EngineDefinition };

const active = <W extends AnyWorkflow>(workflow: W): ChatTurn["state"] => ({ status: "active", workflow });

/** Starts a workflow after the entry router proposed it. */
export async function startWorkflow<W extends AnyWorkflow, Parsed, Services extends object>(
  definition: Definition<W, Parsed, Services>,
  input: WorkflowStart,
  deps: WorkflowDeps<Services>,
  history: readonly ConversationMessage[] = [],
): Promise<ChatTurn> {
  const { log } = deps;
  const workflow = definition.create(input);
  log.info("workflow.started", { workflowType: workflow.type, operationId: workflow.operationId });
  // "…auf 90 Euro ändern, aber noch nicht ausführen" defers from the first message on.
  if (workflow.executionOnHold) log.info("workflow.execution_deferred", { operationId: workflow.operationId });

  const parsed = definition.parse(workflow, input.message, "start");
  // The router already interpreted this message; the interpreter only assigns ambiguous numbers.
  const ambiguous = definition.interpretationReason(parsed, input.message) === "ambiguous";
  let interpreted: InterpretedValues | null = null;
  let interpretationUnavailable = false;
  if (ambiguous && deps.interpret !== undefined) {
    const outcome = await interpretTurn(
      definition,
      workflow,
      input.message,
      history,
      "ambiguous",
      deps.interpret,
      log,
      deps.llm,
    );
    interpretationUnavailable = outcome.unavailable;
    interpreted = outcome.interpretation.kind === "SLOT_VALUES" ? outcome.interpretation.values : {};
  }
  return definition.advance(
    workflow,
    {
      message: input.message,
      parsed,
      interpreted,
      routerHint: input.routerHint,
      deferredNow: workflow.executionOnHold,
      interpretationUnavailable,
      ambiguityUnresolved: ambiguous && !providesValues(interpreted),
    },
    deps,
    true,
  );
}

/**
 * Repeats the prompt for what the workflow still needs after a small-talk
 * acknowledgement. Pure: the workflow is returned unchanged (no slot,
 * authentication, validation, side effect or new operationId).
 */
export function remindWorkflow<W extends AnyWorkflow, Parsed, Services extends object>(
  definition: Definition<W, Parsed, Services>,
  workflow: W,
  acknowledgement: string,
): ChatTurn {
  return { response: definition.pending(workflow, `${acknowledgement} `, "ask"), state: active(workflow) };
}

/**
 * Handles a message while the workflow is active. Never calls the entry router.
 *
 * Simple values are handled by the deterministic parser alone. Only a message
 * the parser cannot resolve on its own is interpreted in context. The
 * interpretation is a proposal: FAQ answers come from the catalog, values are
 * verified and validated by the workflow, and the workflow state is only
 * changed by the definition.
 */
export async function continueWorkflow<W extends AnyWorkflow, Parsed, Services extends object>(
  definition: Definition<W, Parsed, Services>,
  current: W,
  message: string,
  deps: WorkflowDeps<Services>,
  history: readonly ConversationMessage[] = [],
): Promise<ChatTurn> {
  const { log } = deps;
  if (isCancelRequest(message)) {
    return cancel(current, "phrase", log);
  }

  // Execution permission is decided here from explicit wording, never by the model.
  const cue = executionCue(message);
  // "Okay, machen wir weiter": back to the paused workflow. Only repeats what is needed; never a go-ahead.
  if (cue === null && isResumeCue(message)) {
    log.info("workflow.resumed", { awaiting: definition.awaiting(current), operationId: current.operationId });
    return {
      response: definition.pending(current, `${WORKFLOW_MESSAGES.resumed} `, "ask"),
      state: active(current),
    };
  }
  const workflow = applyExecutionCue(current, cue, log);

  const parsed = definition.parse(workflow, message, "continue");
  const reason = definition.interpretationReason(parsed, message);
  let interpreted: InterpretedValues | null = null;
  let interpretationUnavailable = false;
  // With a permission cue the meaning of the turn is known; the interpreter
  // may still help assign numbers, but cannot turn it into a cancel or a question.
  const valuesOnly = cue !== null;

  if (reason !== null && !(valuesOnly && reason === "no_values") && deps.interpret !== undefined) {
    const outcome = await interpretTurn(definition, workflow, message, history, reason, deps.interpret, log, deps.llm);
    const proposed = outcome.interpretation;
    interpretationUnavailable = outcome.unavailable;
    const interpretation: WorkflowInterpretation =
      valuesOnly && proposed.kind !== "SLOT_VALUES" ? { kind: "UNCLEAR" } : proposed;
    // Labelled values in the message are never dropped for a question or a remark.
    const hasLabelledValues = reason === "ambiguous" && definition.hasCandidates(parsed);
    const resume = () => definition.pending(workflow, "", "resume").reply;
    switch (interpretation.kind) {
      case "CANCEL":
        return cancel(workflow, "interpreted", log);
      case "FAQ":
        if (hasLabelledValues) break;
        return interruption(definition, workflow, "faq", log, {
          type: "faq",
          reply: `${getFaqAnswer(interpretation.faqId)}\n\n${resume()}`,
          faqId: interpretation.faqId,
        });
      case "GENERAL": {
        // Explicit workflow values (labelled, not merely guessed from the awaited slot) next to a general
        // question: ambiguous. Nothing is applied and nothing is answered; the customer is asked to separate them.
        if (definition.hasExplicitValues(parsed)) {
          return interruption(definition, workflow, "mixed_intent", log, {
            type: "clarification",
            reply: `${WORKFLOW_MESSAGES.mixedIntent}

${resume()}`,
          });
        }
        // Numbers in a general message are not workflow values; the workflow is returned unchanged.
        const general = await answerGeneral(message, {
          converse: deps.converse,
          chatContext: deps.chatContext ?? [],
          log,
          llm: deps.llm,
          declineReply: WORKFLOW_MESSAGES.notInFaq,
          unavailableReply: WORKFLOW_MESSAGES.generalUnavailable,
          secrets: [...definition.secrets(workflow)],
          resume: resume(),
        });
        return {
          ...interruption(definition, workflow, "general", log, general.response),
          ...(general.chatContext === undefined ? {} : { chatContext: general.chatContext }),
        };
      }
      case "UNSUPPORTED":
        if (hasLabelledValues) break;
        return interruption(definition, workflow, "unsupported", log, {
          type: "fallback",
          reply: `${WORKFLOW_MESSAGES.notInFaq}\n\n${resume()}`,
        });
      case "SLOT_VALUES":
        interpreted = interpretation.values;
        break;
      case "UNCLEAR":
        break;
    }
    interpreted ??= {};
  }
  return definition.advance(
    workflow,
    {
      message,
      parsed,
      interpreted,
      routerHint: null,
      deferredNow: workflow.executionOnHold && !current.executionOnHold,
      interpretationUnavailable,
      ambiguityUnresolved: reason === "ambiguous" && !providesValues(interpreted),
    },
    deps,
    false,
  );
}

/** Puts the workflow on hold ("noch nichts ändern") or releases it ("jetzt ändern"). */
function applyExecutionCue<W extends AnyWorkflow>(workflow: W, cue: "defer" | "proceed" | null, log: EventLogger): W {
  const onHold = cue === "defer" ? true : cue === "proceed" ? false : workflow.executionOnHold;
  if (onHold === workflow.executionOnHold) return workflow;
  log.info(onHold ? "workflow.execution_deferred" : "workflow.execution_released", {
    operationId: workflow.operationId,
  });
  return { ...workflow, executionOnHold: onHold };
}

/** Whether the interpreter proposed at least one value (an empty proposal resolves nothing). */
function providesValues(interpreted: InterpretedValues | null): boolean {
  return interpreted !== null && Object.values(interpreted).some((value) => value !== undefined);
}

type InterpretationOutcome = {
  readonly interpretation: WorkflowInterpretation;
  /** The interpreter failed and was skipped; `interpretation` is then UNCLEAR. */
  readonly unavailable: boolean;
};

/**
 * Asks the interpreter. If it fails for a reason that can go away or that only
 * concerns this message (timeout, rate limit, network, server error, refusal,
 * incomplete or invalid output), the turn continues as if it had answered
 * UNCLEAR: nothing it could have proposed is used, ambiguous candidates and
 * the parser's guesses are dropped by the same code path, and only values the
 * parser validated on its own survive. Credential, quota and configuration
 * failures and unknown errors are not hidden: they propagate and the turn fails
 * without changing the stored state.
 */
async function interpretTurn<W extends AnyWorkflow, Parsed, Services extends object>(
  definition: Definition<W, Parsed, Services>,
  workflow: W,
  message: string,
  history: readonly ConversationMessage[],
  reason: InterpretationReason,
  interpret: WorkflowInterpreter,
  log: EventLogger,
  llm: LlmCallContext | undefined,
): Promise<InterpretationOutcome> {
  const start = performance.now();
  try {
    // The interpreter still takes the one context shape it was written for; the generic context
    // is a subset of it. Workflow-specific interpreter contexts replace this cast.
    const context = definition.contextFor(workflow, history) as WorkflowContext;
    const interpretation = await interpret(message, context, llm);
    log.info("workflow.interpretation", {
      reason,
      kind: interpretation.kind,
      faqId: interpretation.kind === "FAQ" ? interpretation.faqId : null,
      historyMessages: history.length,
      latencyMs: elapsedMs(start),
      operationId: workflow.operationId,
    });
    return { interpretation, unavailable: false };
  } catch (error) {
    const category = llmErrorCategory(error);
    if (category === null || !isDegradable(category)) throw error;
    log.info("workflow.interpretation_unavailable", {
      reason,
      category,
      latencyMs: elapsedMs(start),
      historyMessages: history.length,
      operationId: workflow.operationId,
    });
    return { interpretation: { kind: "UNCLEAR" }, unavailable: true };
  }
}

/** Ends the workflow without any side effect. */
function cancel(workflow: AnyWorkflow, trigger: "phrase" | "interpreted", log: EventLogger): ChatTurn {
  log.info("workflow.completed", { outcome: "cancelled", trigger, operationId: workflow.operationId });
  return {
    response: { type: "workflow_cancelled", reply: WORKFLOW_MESSAGES.cancelled },
    state: IDLE,
  };
}

/** Answers a side question; the workflow is returned unchanged. */
function interruption<W extends AnyWorkflow, Parsed, Services extends object>(
  definition: Definition<W, Parsed, Services>,
  workflow: W,
  kind: "faq" | "unsupported" | "general" | "mixed_intent",
  log: EventLogger,
  response: ChatTurn["response"],
): ChatTurn {
  log.info("workflow.interrupted", {
    kind,
    awaiting: definition.awaiting(workflow),
    operationId: workflow.operationId,
  });
  return { response, state: active(workflow) };
}
