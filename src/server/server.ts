import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  createInMemoryAbschlagService,
  type AbschlagService,
} from "../app/abschlagService";
import { createInMemoryCallbackService, type CallbackService } from "../app/callbackService";
import { handleChatMessage } from "../app/chat";
import { createWorkflowRegistry } from "../app/workflows";
import type { ChatApiResponse } from "../contract/chatApi";
import { handlerFor, type WorkflowRegistry } from "../workflow/registry";
import { appendExchange } from "../conversation/history";
import { IDLE, type ConversationState } from "../conversation/state";
import {
  createInMemoryConversationStore,
  type ConversationRecord,
  type ConversationStore,
} from "../conversation/store";
import { generateGeneralReply, type ConversationGenerator } from "../llm/conversation";
import { isTransient, llmErrorCategory } from "../llm/reliability";
import { routeMessage, type Router } from "../llm/router";
import { interpretWorkflowTurn, type WorkflowInterpreter } from "../llm/workflowInterpreter";
import {
  createRequestLogger,
  describeError,
  elapsedMs,
  withFields,
  type EventLogger,
  type LogFields,
} from "../observability/logger";

const MAX_BODY_BYTES = 10_000;
const MAX_MESSAGE_LENGTH = 1_000;

/** Generic user-facing messages: never include internal error details. */
const ERROR_MESSAGES = {
  invalidRequest: "Die Anfrage ist ungültig.",
  notFound: "Nicht gefunden.",
  internal: "Es ist ein Fehler aufgetreten. Bitte versuchen Sie es später erneut.",
  /** A transient LLM failure: nothing was changed and the same message can be sent again. */
  unavailable: "Der Assistent ist gerade nicht erreichbar. Bitte versuchen Sie es in einem Moment erneut.",
} as const;

class RequestError extends Error {}

function sendJson(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new RequestError("Request body too large");
    }
    chunks.push(buffer);
  }
  // Decode once at the end so multi-byte characters split across chunks stay intact.
  return Buffer.concat(chunks).toString("utf8");
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type ChatRequest = {
  readonly message: string;
  readonly conversationId: string | null;
};

/** Validates the untrusted request body. */
function parseChatRequest(raw: string): ChatRequest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RequestError("Body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new RequestError("Body is not an object");
  }
  const message = "message" in parsed ? parsed.message : undefined;
  if (typeof message !== "string") {
    throw new RequestError("Missing message");
  }
  const trimmed = message.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_MESSAGE_LENGTH) {
    throw new RequestError("Message empty or too long");
  }
  const conversationId = "conversationId" in parsed ? parsed.conversationId : undefined;
  if (conversationId === undefined || conversationId === null) {
    return { message: trimmed, conversationId: null };
  }
  if (typeof conversationId !== "string" || !UUID_PATTERN.test(conversationId)) {
    throw new RequestError("Invalid conversationId");
  }
  return { message: trimmed, conversationId };
}

export type ChatServerDependencies = {
  readonly route?: Router;
  readonly abschlag?: AbschlagService;
  readonly callback?: CallbackService;
  /** Context-aware LLM interpreter for unresolved workflow messages; `null` disables it. */
  readonly interpret?: WorkflowInterpreter | null;
  /** General conversation generator; `null` disables it (general questions get the fixed fallback). */
  readonly converse?: ConversationGenerator | null;
  readonly store?: ConversationStore;
  readonly newOperationId?: () => string;
};

type ResolvedDependencies = {
  readonly route: Router;
  readonly abschlag: AbschlagService;
  readonly callback: CallbackService;
  readonly workflows: WorkflowRegistry;
  readonly interpret: WorkflowInterpreter | null;
  readonly converse: ConversationGenerator | null;
  readonly store: ConversationStore;
  readonly newOperationId: () => string;
};

/** Non-sensitive workflow fields for logs: type, missing slot names, operationId. */
function workflowFields(state: ConversationState, workflows: WorkflowRegistry): LogFields {
  if (state.status === "idle") return { conversationStatus: "idle" };
  return { conversationStatus: "active", ...handlerFor(workflows, state.workflow).logFields(state.workflow) };
}

/**
 * Loads the stored record for a known conversation. Unknown IDs (e.g. after a
 * restart) start a new conversation with a server-generated ID, idle state
 * and empty history; client-chosen IDs are never adopted.
 */
async function loadConversation(
  store: ConversationStore,
  requestedId: string | null,
): Promise<{ conversationId: string; record: ConversationRecord; isNew: boolean }> {
  if (requestedId !== null) {
    const record = await store.get(requestedId);
    if (record !== undefined) {
      return { conversationId: requestedId, record, isNew: false };
    }
  }
  return { conversationId: randomUUID(), record: { state: IDLE, history: [], chatContext: [] }, isNew: true };
}

async function handleChat(
  req: IncomingMessage,
  res: ServerResponse,
  { route, abschlag, callback, workflows, interpret, converse, store, newOperationId }: ResolvedDependencies,
): Promise<void> {
  const requestId = randomUUID();
  let log: EventLogger = createRequestLogger(requestId);
  const start = performance.now();
  // Lets a reported problem be matched to the server logs.
  res.setHeader("X-Request-Id", requestId);

  try {
    let request: ChatRequest;
    try {
      request = parseChatRequest(await readBody(req));
    } catch (error) {
      if (error instanceof RequestError) {
        log.info("chat.invalid_request", { durationMs: elapsedMs(start) });
        sendJson(res, 400, { error: ERROR_MESSAGES.invalidRequest });
        return;
      }
      throw error;
    }

    const { conversationId, record, isNew } = await loadConversation(store, request.conversationId);
    const { state, history, chatContext } = record;
    // Every following line of this request carries the conversationId.
    log = withFields(log, { conversationId });

    // Only the length is logged: messages may contain credentials or personal data.
    log.info("chat.request", {
      messageLength: request.message.length,
      newConversation: isNew,
      ...workflowFields(state, workflows),
    });
    const turn = await handleChatMessage(
      request.message,
      state,
      {
        route,
        abschlag,
        callback,
        workflows,
        newOperationId,
        log,
        ...(interpret === null ? {} : { interpret }),
        ...(converse === null ? {} : { converse }),
      },
      history,
      chatContext,
    );
    // Saved only after the turn succeeded; on error the previous state and
    // history are kept, so a retried turn reuses the same operationId.
    await store.set(conversationId, {
      state: turn.state,
      history: appendExchange(history, request.message, turn.response.reply),
      // Only a shown generated answer extends the generator's context.
      chatContext: turn.chatContext ?? chatContext,
    });
    log.info("chat.response", {
      type: turn.response.type,
      durationMs: elapsedMs(start),
      ...workflowFields(turn.state, workflows),
    });
    // Checked against the shared contract, so the body cannot drift from what the frontend parses.
    const body = {
      conversationId,
      ...turn.response,
      ...(turn.account === undefined ? {} : { account: turn.account }),
    } satisfies ChatApiResponse;
    sendJson(res, 200, body);
  } catch (error) {
    // Nothing was stored for this turn: state and history are as before, so the client can resend.
    const category = llmErrorCategory(error);
    log.error("chat.error", { durationMs: elapsedMs(start), ...describeError(error), llmCategory: category });
    if (category !== null && isTransient(category)) {
      sendJson(res, 503, { error: ERROR_MESSAGES.unavailable });
    } else {
      sendJson(res, 500, { error: ERROR_MESSAGES.internal });
    }
  }
}

/**
 * API-only server with a single route. The user-facing UI is the React app
 * in `frontend/`, which reaches this API through the Vite `/api` proxy.
 */
export function createChatServer(dependencies: ChatServerDependencies = {}): Server {
  const abschlag = dependencies.abschlag ?? createInMemoryAbschlagService();
  const callback = dependencies.callback ?? createInMemoryCallbackService();
  const resolved: ResolvedDependencies = {
    route: dependencies.route ?? ((message, call, history) => routeMessage(message, undefined, call, history)),
    abschlag,
    callback,
    workflows: createWorkflowRegistry({ abschlag, callback }),
    interpret:
      dependencies.interpret === undefined
        ? (message, context, call, spec) => interpretWorkflowTurn(message, context, spec, undefined, call)
        : dependencies.interpret,
    converse:
      dependencies.converse === undefined
        ? (input, call) => generateGeneralReply(input, undefined, call)
        : dependencies.converse,
    store: dependencies.store ?? createInMemoryConversationStore(),
    newOperationId: dependencies.newOperationId ?? randomUUID,
  };
  return createServer(async (req, res) => {
    try {
      if (req.method === "POST" && req.url === "/api/chat") {
        await handleChat(req, res, resolved);
      } else {
        sendJson(res, 404, { error: ERROR_MESSAGES.notFound });
      }
    } catch (error) {
      // Chat errors are handled in handleChat; this is a last-resort safety net.
      console.error(JSON.stringify({ time: new Date().toISOString(), event: "server.error", ...describeError(error) }));
      if (!res.headersSent) {
        sendJson(res, 500, { error: ERROR_MESSAGES.internal });
      }
    }
  });
}
