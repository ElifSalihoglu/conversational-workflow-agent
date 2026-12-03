import { isResumeCue } from "../app/conversationGuard";
import { answerGeneral } from "../app/generalConversation";
import { createKnowledgeService } from "../app/knowledgeService";
import { WORKFLOW_MESSAGES } from "../app/workflowMessages";
import type { ConversationMessage } from "../conversation/history";
import { isDegradable, llmErrorCategory, type LlmCallContext } from "../llm/reliability";
import type { WorkflowInterpretation, WorkflowInterpreter } from "../llm/workflowInterpreter";
import { elapsedMs, type EventLogger } from "../observability/logger";
import {
  IDLE,
  type AnyWorkflow,
  type CandidateValues,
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

type Definition<W extends AnyWorkflow, Parsed, Services extends object> = WorkflowDefinition<W, Parsed, Services>;

export type { Definition as EngineDefinition };

const FAQ_ONLY = createKnowledgeService();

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
  let interpreted: CandidateValues | null = null;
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
 * interpretation is a proposal: answers come from the knowledge service, values are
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
  const { log, knowledge = FAQ_ONLY } = deps;
  if (isCancelRequest(message)) {
    return cancel(definition, current, "phrase", log);
  }

  // Execution permission is decided here from explicit wording, never by the model.
  const cue = executionCue(message);
  // "Okay, machen wir weiter": back to the paused workflow. Only repeats what is needed; never a go-ahead.
  if (cue === null && isResumeCue(message)) {
    log.info("workflow.resumed", { awaiting: definition.awaiting(current), operationId: current.operationId });
    return {
      response: definition.pending(current, `${definition.replies.resumed} `, "ask"),
      state: active(current),
    };
  }
  const workflow = applyExecutionCue(current, cue, log);

  const parsed = definition.parse(workflow, message, "continue");
  const reason = definition.interpretationReason(parsed, message);
  let interpreted: CandidateValues | null = null;
  let interpretationUnavailable = false;
  // With a permission cue the meaning of the turn is known; the interpreter
  // may still help assign numbers, but cannot turn it into a cancel or a question.
  const valuesOnly = cue !== null;

  if (reason !== null && !(valuesOnly && reason === "no_values") && deps.interpret !== undefined) {
    const outcome = await interpretTurn(definition, workflow, message, history, reason, deps.interpret, log, deps.llm);
    const proposed = outcome.interpretation;
    interpretationUnavailable = outcome.unavailable;
    const interpretation: WorkflowInterpretation =
      valuesOnly && proposed.kind !== "SLOT_VALUES"
        ? { kind: "UNCLEAR" }
        : // Without document answering a document question is simply an unsupported one.
          proposed.kind === "DOCUMENT_QUESTION" && !knowledge.answersDocuments
          ? { kind: "UNSUPPORTED" }
          : proposed;
    // Labelled values in the message are never dropped for a question or a remark.
    const hasLabelledValues = reason === "ambiguous" && definition.hasCandidates(parsed);
    const resume = () => definition.pending(workflow, "", "resume").reply;
    // Explicit values (labelled, not merely guessed from the awaited slot) next to a question that is answered
    // by a model: ambiguous. Nothing is applied and nothing is answered; the customer is asked to separate them.
    const mixedIntent = () =>
      interruption(definition, workflow, "mixed_intent", log, {
        type: "clarification",
        reply: `${definition.replies.mixedIntent}\n\n${resume()}`,
      });
    switch (interpretation.kind) {
      case "CANCEL":
        return cancel(definition, workflow, "interpreted", log);
      case "FAQ":
        if (hasLabelledValues) break;
        return interruption(definition, workflow, "faq", log, knowledge.faq(interpretation.faqId, resume()));
      case "DOCUMENT_QUESTION":
        // Like a general question: nothing in it is collected, and the workflow is returned unchanged.
        if (definition.hasExplicitValues(parsed)) return mixedIntent();
        return interruption(
          definition,
          workflow,
          "document",
          log,
          await knowledge.document(message, {
            log,
            llm: deps.llm,
            secrets: definition.secrets(workflow),
            declineReply: WORKFLOW_MESSAGES.notInFaq,
            resume: resume(),
            onDraft: deps.onDraft,
          }),
        );
      case "GENERAL": {
        // Explicit workflow values (labelled, not merely guessed from the awaited slot) next to a general
        // question: ambiguous. Nothing is applied and nothing is answered; the customer is asked to separate them.
        if (definition.hasExplicitValues(parsed)) return mixedIntent();
        // Numbers in a general message are not workflow values; the workflow is returned unchanged.
        const general = await answerGeneral(message, {
          converse: deps.converse,
          chatContext: deps.chatContext ?? [],
          summary: deps.chatSummary ?? "",
          log,
          llm: deps.llm,
          declineReply: WORKFLOW_MESSAGES.notInFaq,
          unavailableReply: WORKFLOW_MESSAGES.generalUnavailable,
          secrets: [...definition.secrets(workflow)],
          resume: resume(),
          onDraft: deps.onDraft,
        });
        return {
          ...interruption(definition, workflow, "general", log, general.response),
          ...(general.generalExchange === undefined ? {} : { generalExchange: general.generalExchange }),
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
function providesValues(interpreted: CandidateValues | null): boolean {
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
    // The workflow supplies both the context and the interpreter definition (prompt and output schema).
    const interpretation = await interpret(
      message,
      definition.contextFor(workflow, history),
      llm,
      definition.interpreter,
    );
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
function cancel<W extends AnyWorkflow, Parsed, Services extends object>(
  definition: Definition<W, Parsed, Services>,
  workflow: W,
  trigger: "phrase" | "interpreted",
  log: EventLogger,
): ChatTurn {
  log.info("workflow.completed", { outcome: "cancelled", trigger, operationId: workflow.operationId });
  return {
    response: { type: "workflow_cancelled", reply: definition.replies.cancelled },
    state: IDLE,
  };
}

/** Answers a side question; the workflow is returned unchanged. */
function interruption<W extends AnyWorkflow, Parsed, Services extends object>(
  definition: Definition<W, Parsed, Services>,
  workflow: W,
  kind: "faq" | "document" | "unsupported" | "general" | "mixed_intent",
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
