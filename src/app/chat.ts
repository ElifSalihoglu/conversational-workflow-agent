import { randomUUID } from "node:crypto";
import { getFaqAnswer } from "../data/faq";
import type { ConversationMessage } from "../conversation/history";
import { IDLE, type ConversationState } from "../conversation/state";
import type { ConversationGenerator } from "../llm/conversation";
import type { Router } from "../llm/router";
import type { WorkflowInterpreter } from "../llm/workflowInterpreter";
import { createTurnContext } from "../llm/reliability";
import { elapsedMs, noopLogger, type EventLogger } from "../observability/logger";
import type { AbschlagService } from "./abschlagService";
import type { ChatTurn } from "./abschlagWorkflow";
import { handlerFor, handlerForIntent, type WorkflowRegistry } from "../workflow/registry";
import type { WorkflowRuntime } from "../workflow/types";
import { createWorkflowRegistry } from "./workflows";
import {
  SMALL_TALK_REPLIES,
  SMALL_TALK_WORKFLOW_ACKNOWLEDGEMENTS,
  detectSmallTalk,
} from "./smallTalk";
import { hasTransactionalSignal } from "./conversationGuard";
import { answerGeneral } from "./generalConversation";
import { WORKFLOW_MESSAGES } from "./workflowMessages";

export type { AccountStatus, ChatResponse } from "../contract/chatApi";
export type { ChatTurn } from "./abschlagWorkflow";

/**
 * Reply when no approved FAQ answer and no supported action applies. It says
 * that the FAQ has no answer (it never guesses) and names the supported
 * capabilities. Fixed text: the LLM never describes capabilities.
 */
export const FAQ_FALLBACK_MESSAGE = `${WORKFLOW_MESSAGES.notInFaq} Ich kann Fragen zu Ihrem Abschlag beantworten und Ihnen helfen, Ihren Abschlag zu ändern.`;

export type ChatDependencies = {
  readonly route: Router;
  readonly abschlag: AbschlagService;
  /** Workflow handlers; by default built from the services above. When given, it supplies the services. */
  readonly workflows?: WorkflowRegistry;
  /** Optional context-aware interpreter for workflow messages the parser cannot resolve. */
  readonly interpret?: WorkflowInterpreter;
  /** Optional general conversation generator; without it general questions get the fixed fallback. */
  readonly converse?: ConversationGenerator;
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
 * - Otherwise: the LLM router proposes FAQ / CHANGE_ABSCHLAG / GENERAL /
 *   UNSUPPORTED / UNCLEAR, and code decides what to reply. FAQ replies are
 *   always the approved text. GENERAL goes to the general conversation
 *   generator (no workflow, no customer data); ambiguous mixes are clarified.
 *
 * `state` is the authoritative workflow state; `history` is bounded,
 * untrusted context only; `chatContext` is the generator's separate,
 * redacted context of general turns. Returns the reply and the next state; storing the
 * state and recording the exchange in the history is the caller's job.
 * Router and service errors are propagated to the caller. So are interpreter
 * errors, except failures that can go away or concern only one message: those
 * degrade the turn (see interpretTurn in abschlagWorkflow.ts). All LLM calls of
 * one turn share one time budget (`llm` below).
 */
export async function handleChatMessage(
  message: string,
  state: ConversationState,
  {
    route,
    abschlag,
    workflows = createWorkflowRegistry({ abschlag }),
    interpret,
    converse,
    newOperationId = randomUUID,
    log = noopLogger,
  }: ChatDependencies,
  history: readonly ConversationMessage[] = [],
  chatContext: readonly ConversationMessage[] = [],
): Promise<ChatTurn> {
  // One logger and one time budget for every LLM call of this turn (router, then interpreter).
  const llm = createTurnContext(log);
  const runtime: WorkflowRuntime = {
    log,
    llm,
    chatContext,
    ...(interpret ? { interpret } : {}),
    ...(converse ? { converse } : {}),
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
    return handlerFor(workflows, state.workflow).continue(state.workflow, message, runtime, history);
  }

  if (smallTalk !== null) {
    log.info("conversation.small_talk", { category: smallTalk, workflowActive: false });
    return {
      response: { type: "small_talk", reply: SMALL_TALK_REPLIES[smallTalk], category: smallTalk },
      state: IDLE,
    };
  }

  const start = performance.now();
  const decision = await route(message, llm, history);
  const workflowHandler = handlerForIntent(workflows, decision.intent);
  log.info("conversation.route", {
    intent: decision.intent,
    faqId: decision.intent === "FAQ" ? decision.faqId : null,
    amountProposed: workflowHandler !== undefined && workflowHandler.routerHint(decision) !== null,
    latencyMs: elapsedMs(start),
  });

  switch (decision.intent) {
    case "FAQ":
      return {
        response: { type: "faq", reply: getFaqAnswer(decision.faqId), faqId: decision.faqId },
        state: IDLE,
      };
    case "GENERAL": {
      // A general question that also carries a change request or credentials is ambiguous: clarified, not answered.
      if (hasTransactionalSignal(message)) {
        return { response: { type: "clarification", reply: WORKFLOW_MESSAGES.mixedIntent }, state: IDLE };
      }
      const general = await answerGeneral(message, {
        converse,
        chatContext,
        log,
        llm,
        declineReply: FAQ_FALLBACK_MESSAGE,
        unavailableReply: WORKFLOW_MESSAGES.generalUnavailable,
      });
      return {
        response: general.response,
        state: IDLE,
        ...(general.chatContext === undefined ? {} : { chatContext: general.chatContext }),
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
        history,
      );
    }
  }
}
