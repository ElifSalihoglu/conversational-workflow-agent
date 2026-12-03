/*
 * Test harness shared by the workflow and orchestrator tests: it runs a
 * conversation through handleChatMessage the way the server does (state,
 * bounded history and the generator's context carried from turn to turn, one
 * workflow registry with long-lived services) and records what the tests
 * assert on. Only the LLM components are faked, through the options.
 */
import assert from "node:assert/strict";
import { appendExchange, appendGeneralExchange, selectContext, type ConversationMessage } from "../../conversation/history";
import { IDLE, type ChangeAbschlagWorkflow, type ConversationState } from "../../conversation/state";
import type { ConversationGenerator, ConversationInput } from "../../llm/conversation";
import type { LlmCallContext } from "../../llm/reliability";
import type { RouteDecision, Router } from "../../llm/router";
import type { WorkflowContext, WorkflowInterpreter } from "../../llm/workflowInterpreter";
import type { LogFields } from "../../observability/logger";
import type { DocumentAnswerer } from "../../rag/runtime";
import { createInMemoryAbschlagService, type AbschlagService } from "../abschlagService";
import { createInMemoryCallbackService, type CallbackService } from "../callbackService";
import { handleChatMessage, type ChatTurn } from "../chat";
import { handlerFor } from "../../workflow/registry";
import { createWorkflowRegistry } from "../workflows";

export const changeTo = (requestedAmount: number | null): RouteDecision => ({
  intent: "CHANGE_ABSCHLAG",
  requestedAmount,
});

/** The Abschlag workflow of an active state; fails the test otherwise. */
export function activeAbschlag(state: ConversationState | undefined): ChangeAbschlagWorkflow {
  assert.ok(state?.status === "active", "expected an active workflow");
  assert.ok(state.workflow.type === "CHANGE_ABSCHLAG", "expected the Abschlag workflow");
  return state.workflow;
}

/** Wraps a service so every call to the mutation boundary is recorded, e.g. "changeAbschlag:90". */
export function spyAbschlagService(inner = createInMemoryAbschlagService()) {
  const calls: string[] = [];
  const service: AbschlagService = {
    changeAbschlag: async (input) => {
      calls.push(`changeAbschlag:${input.requestedAmount}`);
      return inner.changeAbschlag(input);
    },
    requestEmployeeCallback: async (input) => {
      calls.push(`requestEmployeeCallback:${input.requestedAmount}`);
      return inner.requestEmployeeCallback(input);
    },
    getScheduledAbschlag: (customerId) => inner.getScheduledAbschlag(customerId),
    findOperation: (operationId) => inner.findOperation(operationId),
  };
  return { service, calls, inner };
}

/** A failure after the change was applied (a lost response): the first changeAbschlag throws after committing. */
export function failingAfterCommitOnce(inner: AbschlagService): AbschlagService {
  let failNext = true;
  return {
    changeAbschlag: async (input) => {
      const result = await inner.changeAbschlag(input);
      if (failNext) {
        failNext = false;
        throw new Error("timeout after commit");
      }
      return result;
    },
    requestEmployeeCallback: inner.requestEmployeeCallback,
    getScheduledAbschlag: inner.getScheduledAbschlag,
    findOperation: inner.findOperation,
  };
}

export type ConversationOptions = {
  /** The entry router; by default every message is UNSUPPORTED. */
  readonly route?: Router;
  /** The workflow interpreter; by default none is configured. */
  readonly interpret?: WorkflowInterpreter;
  /** The general conversation generator; by default none is configured. */
  readonly converse?: ConversationGenerator;
  /** Document answering; by default RAG is off. */
  readonly documents?: DocumentAnswerer;
  /** Replaces the Abschlag service (default: a recording spy over the in-memory service). */
  readonly abschlag?: AbschlagService;
  /** Replaces the callback service (default: the in-memory service, listed in `callbacks`). */
  readonly callback?: CallbackService;
  /** Default: op-1, op-2, … */
  readonly newOperationId?: () => string;
};

export function createConversation(options: ConversationOptions = {}) {
  const spy = spyAbschlagService();
  const abschlag = options.abschlag ?? spy.service;
  const defaultCallback = createInMemoryCallbackService();
  const callback = options.callback ?? defaultCallback;
  let operations = 0;

  const routerCalls: { message: string; call: LlmCallContext | undefined; history: readonly ConversationMessage[] | undefined }[] = [];
  const interpreterCalls: { message: string; context: WorkflowContext; call: LlmCallContext | undefined }[] = [];
  const generatorCalls: { input: ConversationInput; call: LlmCallContext | undefined }[] = [];
  const events: { event: string; fields: LogFields }[] = [];
  const record = (event: string, fields: LogFields = {}) => void events.push({ event, fields });
  const { route, interpret, converse } = options;

  const deps = {
    route: async (message, call, history) => {
      routerCalls.push({ message, call, history });
      return route === undefined ? ({ intent: "UNSUPPORTED" } as const) : route(message, call, history);
    },
    abschlag,
    callback,
    ...(options.documents === undefined ? {} : { documents: options.documents }),
    workflows: createWorkflowRegistry({ abschlag, callback }),
    newOperationId: options.newOperationId ?? (() => `op-${++operations}`),
    log: { info: record, error: record },
    ...(interpret === undefined
      ? {}
      : {
          interpret: (async (message, context, call, spec) => {
            interpreterCalls.push({ message, context, call });
            return interpret(message, context, call, spec);
          }) satisfies WorkflowInterpreter,
        }),
    ...(converse === undefined
      ? {}
      : {
          converse: async (input: ConversationInput, call?: LlmCallContext) => {
            generatorCalls.push({ input, call });
            return converse(input, call);
          },
        }),
  } satisfies Parameters<typeof handleChatMessage>[2];

  const secretsOf = (s: ConversationState) =>
    s.status === "idle" ? [] : handlerFor(deps.workflows, s.workflow).secrets(s.workflow);
  const turns: ChatTurn[] = [];
  let state: ConversationState = IDLE;
  let history: readonly ConversationMessage[] = [];
  let chatContext: readonly ConversationMessage[] = [];

  const conversation = {
    /** The dependencies every turn runs with, for tests that resend a turn from an earlier state. */
    deps,
    turns,
    routerCalls,
    interpreterCalls,
    generatorCalls,
    events,
    /** The real in-memory Abschlag service behind the spy (effects, scheduled amounts). */
    abschlag: spy.inner,
    /** Calls to the default spy, e.g. "changeAbschlag:90". Empty when `options.abschlag` replaced it. */
    serviceCalls: spy.calls,
    /** Callbacks registered through the default callback service. */
    callbacks: defaultCallback.scheduledCallbacks,
    get state() {
      return state;
    },
    get chatContext() {
      return chatContext;
    },
    get last(): ChatTurn {
      const last = turns.at(-1);
      assert.ok(last !== undefined, "no turn yet");
      return last;
    },
    get eventNames() {
      return events.map(({ event }) => event);
    },
    /** Every log line as JSON, for checking what is and is not logged. */
    get logText() {
      return events.map(({ event, fields }) => JSON.stringify({ event, ...fields })).join("\n");
    },
    /** One turn, threading state, history and context like the server does. */
    async say(message: string): Promise<ChatTurn> {
      const before = state;
      const turn = await handleChatMessage(message, state, deps, selectContext({ history, chatContext }));
      turns.push(turn);
      state = turn.state;
      history = appendExchange(history, message, turn.response.reply);
      const ex = turn.generalExchange;
      if (ex !== undefined) {
        // Like the server: the exchange is appended to the stored context, redacted with the credentials of both states.
        const secrets = [...secretsOf(before), ...secretsOf(turn.state)];
        chatContext = appendGeneralExchange(chatContext, ex.userMessage, ex.assistantReply, secrets);
      }
      return turn;
    },
    async run(messages: readonly string[]) {
      for (const message of messages) await conversation.say(message);
      return conversation;
    },
  };
  return conversation;
}
