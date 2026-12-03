import { randomUUID } from "node:crypto";
import type { SelectedContext } from "../conversation/history";
import { IDLE, type ConversationState } from "../conversation/state";
import type { ConversationGenerator } from "../llm/conversation";
import type { Router } from "../llm/router";
import type { WorkflowInterpreter } from "../llm/workflowInterpreter";
import { createTurnContext, type LlmCallContext } from "../llm/reliability";
import { elapsedMs, noopLogger, type EventLogger } from "../observability/logger";
import type { DocumentAnswerer } from "../rag/runtime";
import type { AuthThrottle } from "../workflow/credentials";
import { handlerFor, handlerForIntent, type WorkflowRegistry } from "../workflow/registry";
import type { ChatTurn, WorkflowRuntime } from "../workflow/types";
import { createWorkflowRegistry, type WorkflowServices } from "./workflows";
import {
  SMALL_TALK_REPLIES,
  SMALL_TALK_WORKFLOW_ACKNOWLEDGEMENTS,
  detectSmallTalk,
} from "./smallTalk";
import { hasTransactionalSignal } from "./conversationGuard";
import { answerGeneral } from "./generalConversation";
import { createKnowledgeService } from "./knowledgeService";
import { WORKFLOW_MESSAGES } from "./workflowMessages";

export type { AccountStatus, ChatResponse } from "../contract/chatApi";
export type { ChatTurn } from "../workflow/types";

/**
 * Reply when no approved FAQ answer and no supported action applies. It says
 * that the FAQ has no answer (it never guesses) and names the supported
 * capabilities. Fixed text: the LLM never describes capabilities.
 */
export const FAQ_FALLBACK_MESSAGE = `${WORKFLOW_MESSAGES.notInFaq} Ich kann Fragen zu Ihrem Abschlag beantworten, Ihnen helfen, Ihren Abschlag zu ändern, und einen Rückruf für Sie vereinbaren.`;

const NO_CONTEXT: SelectedContext = { router: [], interpreter: [], generator: [], summary: "" };

export type ChatDependencies = WorkflowServices & {
  readonly route: Router;
  /** Workflow handlers; by default built from the workflow services. When given, it supplies them. */
  readonly workflows?: WorkflowRegistry;
  /** Optional context-aware interpreter for workflow messages the parser cannot resolve. */
  readonly interpret?: WorkflowInterpreter;
  /** Optional general conversation generator; without it general questions get the fixed fallback. */
  readonly converse?: ConversationGenerator;
  /** Limits failed authentications across conversations; the server supplies one per client. */
  readonly authThrottle?: AuthThrottle;
  /** Document answering (RAG); without it document questions get the fixed fallback. */
  readonly documents?: DocumentAnswerer;
  /** The turn's logger and shared deadline; created here when the caller does not need it (see createTurnContext). */
  readonly llm?: LlmCallContext;
  /**
   * Receives previews of generated answers (general and document questions) while
   * they are written. Workflow replies are never previewed; the returned response
   * is authoritative.
   */
  readonly onDraft?: (text: string) => void;
  /** Generates the operationId for a new workflow; injectable for tests. */
  readonly newOperationId?: () => string;
  readonly log?: EventLogger;
};

/**
 * Entry point for one chat message.
 *
 * - Pure small talk (whole message, exact match): fixed reply, no LLM call.
 *   During an active workflow it only repeats the pending prompt.
 * - Active workflow: handled from state; the entry router is NOT called.
 *   Messages the parser cannot resolve may be interpreted in context
 *   (recent `history` + safe workflow summary), e.g. a FAQ question.
 * - Otherwise: the LLM router proposes FAQ / DOCUMENT_QUESTION / a workflow /
 *   GENERAL / UNSUPPORTED / UNCLEAR, and code decides what to reply. FAQ replies
 *   are always the approved text; document answers carry citations. GENERAL goes to the general conversation
 *   generator (no workflow, no customer data); ambiguous mixes are clarified.
 *
 * `state` is the authoritative workflow state; `context` is the redacted,
 * bounded memory each component receives (see selectContext): untrusted
 * context only, the generator's from general turns only. Returns the reply and the next state; storing the
 * state and recording the exchange in the history is the caller's job.
 * Router and service errors are propagated to the caller. So are interpreter
 * errors, except failures that can go away or concern only one message: those
 * degrade the turn (see interpretTurn in workflow/engine.ts). All LLM calls of
 * one turn share one time budget (`llm` below).
 */
export async function handleChatMessage(
  message: string,
  state: ConversationState,
  deps: ChatDependencies,
  context: SelectedContext = NO_CONTEXT,
): Promise<ChatTurn> {
  const { route, interpret, converse, onDraft, newOperationId = randomUUID, log = noopLogger } = deps;
  const workflows = deps.workflows ?? createWorkflowRegistry(deps);
  // One logger and one time budget for every LLM call of this turn (router, then interpreter).
  const llm = deps.llm ?? createTurnContext(log);
  const knowledge = createKnowledgeService({ documents: deps.documents });
  const runtime: WorkflowRuntime = {
    log,
    llm,
    knowledge,
    ...(deps.authThrottle ? { authThrottle: deps.authThrottle } : {}),
    chatContext: context.generator,
    chatSummary: context.summary,
    ...(interpret ? { interpret } : {}),
    ...(converse ? { converse } : {}),
    ...(onDraft ? { onDraft } : {}),
  };
  // Exact whole-message match only; mixed messages continue below unchanged.
  const smallTalk = detectSmallTalk(message);

  if (state.status === "active") {
    if (smallTalk !== null) {
      log.info("conversation.small_talk", { category: smallTalk, workflowActive: true });
      return handlerFor(workflows, state.workflow).remind(
        state.workflow,
        SMALL_TALK_WORKFLOW_ACKNOWLEDGEMENTS[smallTalk],
      );
    }
    return handlerFor(workflows, state.workflow).continue(state.workflow, message, runtime, context.interpreter);
  }

  if (smallTalk !== null) {
    log.info("conversation.small_talk", { category: smallTalk, workflowActive: false });
    return {
      response: { type: "small_talk", reply: SMALL_TALK_REPLIES[smallTalk], category: smallTalk },
      state: IDLE,
    };
  }

  const start = performance.now();
  const decision = await route(message, llm, context.router);
  const workflowHandler = handlerForIntent(workflows, decision.intent);
  log.info("conversation.route", {
    intent: decision.intent,
    faqId: decision.intent === "FAQ" ? decision.faqId : null,
    amountProposed: workflowHandler !== undefined && workflowHandler.routerHint(decision) !== null,
    latencyMs: elapsedMs(start),
  });

  switch (decision.intent) {
    case "FAQ":
      return { response: knowledge.faq(decision.faqId), state: IDLE };
    case "DOCUMENT_QUESTION": {
      // As for GENERAL below: a question carrying a change request or credentials is clarified, not answered.
      if (knowledge.answersDocuments && hasTransactionalSignal(message)) {
        return { response: { type: "clarification", reply: WORKFLOW_MESSAGES.mixedIntentIdle }, state: IDLE };
      }
      return {
        response: await knowledge.document(message, { log, llm, declineReply: FAQ_FALLBACK_MESSAGE, onDraft }),
        state: IDLE,
      };
    }
    case "GENERAL": {
      // A general question that also carries a change request or credentials is ambiguous: clarified, not answered.
      if (hasTransactionalSignal(message)) {
        return { response: { type: "clarification", reply: WORKFLOW_MESSAGES.mixedIntentIdle }, state: IDLE };
      }
      const general = await answerGeneral(message, {
        converse,
        chatContext: context.generator,
        summary: context.summary,
        log,
        llm,
        declineReply: FAQ_FALLBACK_MESSAGE,
        unavailableReply: WORKFLOW_MESSAGES.generalUnavailable,
        onDraft,
      });
      return {
        response: general.response,
        state: IDLE,
        ...(general.generalExchange === undefined ? {} : { generalExchange: general.generalExchange }),
      };
    }
    case "UNCLEAR":
      return { response: { type: "clarification", reply: WORKFLOW_MESSAGES.unclear }, state: IDLE };
    case "UNSUPPORTED":
      return { response: { type: "fallback", reply: FAQ_FALLBACK_MESSAGE }, state: IDLE };
    default: {
      // Any other routed intent starts the workflow registered for it. An intent without a handler fails closed.
      if (workflowHandler === undefined) {
        log.info("conversation.route_unregistered", { intent: decision.intent });
        return { response: { type: "fallback", reply: FAQ_FALLBACK_MESSAGE }, state: IDLE };
      }
      return workflowHandler.start(
        { operationId: newOperationId(), message, routerHint: workflowHandler.routerHint(decision) },
        runtime,
        context.interpreter,
      );
    }
  }
}
