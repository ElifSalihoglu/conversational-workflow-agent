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
import { outputViolation } from "../app/conversationGuard";
import { createWorkflowRegistry } from "../app/workflows";
import type { ChatApiErrorBody, ChatApiResponse, ChatStreamEvent } from "../contract/chatApi";
import { handlerFor, type WorkflowRegistry } from "../workflow/registry";
import { appendExchange, contextStats, selectContext } from "../conversation/history";
import {
  appendGeneralMemory,
  redactGeneralMemory,
  summarizeIfDue,
  type Summarizer,
} from "../conversation/summarization";
import { IDLE, type ConversationState } from "../conversation/state";
import {
  createInMemoryConversationStore,
  type ConversationRecord,
  type ConversationStore,
} from "../conversation/store";
import { generateGeneralReply, type ConversationGenerator } from "../llm/conversation";
import { createTurnContext, isTransient, llmErrorCategory } from "../llm/reliability";
import { summarizeConversation } from "../llm/summarizer";
import { routeMessage, type Router } from "../llm/router";
import type { DocumentAnswerer } from "../rag/runtime";
import { interpretWorkflowTurn, type WorkflowInterpreter } from "../llm/workflowInterpreter";
import { AuthThrottledError, createLimiter, type Limits } from "./limits";
import { createHeaderCheck, isJsonContent } from "./requestGuard";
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
  busy: "Ihre vorherige Nachricht wird noch bearbeitet. Bitte versuchen Sie es in einem Moment erneut.",
  rate_limited: "Zu viele Anfragen. Bitte warten Sie einen Moment.",
  server_busy: "Der Assistent ist gerade ausgelastet. Bitte versuchen Sie es in einem Moment erneut.",
  auth_throttled: "Zu viele fehlgeschlagene Anmeldeversuche. Bitte versuchen Sie es später erneut.",
} as const;

/** Response types that follow an applied operation. */
const APPLIED_RESPONSES: ReadonlySet<ChatApiResponse["type"]> = new Set([
  "abschlag_changed",
  "employee_callback",
  "callback_scheduled",
]);

class RequestError extends Error {}

function sendJson(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function sendTooManyRequests(
  res: ServerResponse,
  code: "rate_limited" | "server_busy" | "auth_throttled",
  retryAfterSeconds: number,
): void {
  res.setHeader("Retry-After", retryAfterSeconds);
  sendJson(res, 429, { error: ERROR_MESSAGES[code], code } satisfies ChatApiErrorBody);
}

const STREAM_TYPE = "application/x-ndjson";

/**
 * Writes drafts for a client that asked for a stream. The headers go out with the
 * first draft, so a turn without one is answered exactly like a non-streaming request.
 */
function draftWriter(res: ServerResponse): (text: string) => void {
  let last = "";
  return (text) => {
    if (text === last || res.writableEnded || res.destroyed) return;
    last = text;
    if (!res.headersSent) {
      res.writeHead(200, { "Content-Type": `${STREAM_TYPE}; charset=utf-8`, "Cache-Control": "no-store" });
    }
    res.write(`${JSON.stringify({ event: "draft", text } satisfies ChatStreamEvent)}\n`);
  };
}

/** The result or failure of a turn: as the closing line if drafts were sent, else as a JSON response. */
function sendOutcome(res: ServerResponse, status: number, body: ChatApiResponse | ChatApiErrorBody): void {
  if (!res.headersSent) {
    sendJson(res, status, body);
    return;
  }
  const event: ChatStreamEvent =
    "error" in body ? { event: "error", ...body } : { event: "final", response: body };
  res.end(`${JSON.stringify(event)}\n`);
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
  /**
   * Summarizer for the general conversation's older turns. By default the real one,
   * but only together with the real generator; `null` disables summarization.
   */
  readonly summarize?: Summarizer | null;
  readonly store?: ConversationStore;
  readonly newOperationId?: () => string;
  /** Document answering (RAG). Off unless supplied; main.ts supplies it when RAG is enabled. */
  readonly documents?: DocumentAnswerer;
  /** Rejects when the database cannot serve requests; supplied with persistence, reported by GET /health. */
  readonly checkDatabase?: () => Promise<unknown>;
  /** Host names accepted besides the loopback names (see requestGuard.ts). */
  readonly allowedHosts?: readonly string[];
  /** Overrides of DEFAULT_LIMITS. */
  readonly limits?: Partial<Limits>;
  /** Monotonic milliseconds for the limit windows; injectable for tests. */
  readonly now?: () => number;
};

type ResolvedDependencies = {
  readonly route: Router;
  readonly abschlag: AbschlagService;
  readonly callback: CallbackService;
  readonly workflows: WorkflowRegistry;
  readonly interpret: WorkflowInterpreter | null;
  readonly converse: ConversationGenerator | null;
  readonly summarize: Summarizer | null;
  readonly store: ConversationStore;
  readonly newOperationId: () => string;
  readonly documents: DocumentAnswerer | undefined;
  /** Conversations with a running turn: an in-process lock, so it covers this server only. */
  readonly activeTurns: Set<string>;
  readonly limiter: ReturnType<typeof createLimiter>;
};

/** Non-sensitive workflow fields for logs: type, missing slot names, operationId. */
function workflowFields(state: ConversationState, workflows: WorkflowRegistry): LogFields {
  if (state.status === "idle") return { conversationStatus: "idle" };
  return { conversationStatus: "active", ...handlerFor(workflows, state.workflow).logFields(state.workflow) };
}

/** Credential values the workflow holds in this state; none when idle. */
function workflowSecrets(state: ConversationState, workflows: WorkflowRegistry): readonly string[] {
  return state.status === "idle" ? [] : handlerFor(workflows, state.workflow).secrets(state.workflow);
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
  return { conversationId: randomUUID(), record: { state: IDLE, history: [], chatContext: [], summary: "", pendingSummary: [] }, isNew: true };
}

async function handleChat(
  req: IncomingMessage,
  res: ServerResponse,
  { route, abschlag, callback, workflows, interpret, converse, summarize, store, newOperationId, documents, activeTurns, limiter }: ResolvedDependencies,
): Promise<void> {
  const requestId = randomUUID();
  let log: EventLogger = createRequestLogger(requestId);
  const start = performance.now();
  // Lets a reported problem be matched to the server logs.
  res.setHeader("X-Request-Id", requestId);
  let lockedId: string | null = null;
  let turnStarted = false;
  // The socket address only: forwarding headers are client-controlled.
  const client = req.socket.remoteAddress ?? "unknown";

  try {
    const wait = limiter.admitRequest(client);
    if (wait > 0) {
      log.info("chat.rate_limited", { retryAfterSeconds: wait });
      sendTooManyRequests(res, "rate_limited", wait);
      return;
    }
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

    // One turn per conversation, from reading its state until it is saved: parallel turns would act on the
    // same snapshot. Check and add are synchronous. A new conversation needs no lock: its ID is not yet known
    // to any client.
    if (request.conversationId !== null && activeTurns.has(request.conversationId)) {
      log.info("chat.conversation_busy", { conversationId: request.conversationId });
      sendJson(res, 409, { error: ERROR_MESSAGES.busy, code: "conversation_busy" } satisfies ChatApiErrorBody);
      return;
    }
    turnStarted = limiter.startTurn();
    if (!turnStarted) {
      log.info("chat.server_busy");
      sendTooManyRequests(res, "server_busy", 1);
      return;
    }
    if (request.conversationId !== null) {
      activeTurns.add(request.conversationId);
      lockedId = request.conversationId;
    }

    const { conversationId, record, isNew } = await loadConversation(store, request.conversationId);
    const { state } = record;
    // What each component sees: redacted on read with the credentials known before the turn.
    const secretsBefore = workflowSecrets(state, workflows);
    const context = selectContext(record, secretsBefore);
    // Every following line of this request carries the conversationId.
    log = withFields(log, { conversationId });

    // Only the length is logged: messages may contain credentials or personal data.
    log.info("chat.request", {
      messageLength: request.message.length,
      newConversation: isNew,
      ...workflowFields(state, workflows),
    });
    log.info("chat.context", contextStats(record, context));
    // One deadline for every LLM call of the turn, the summarization after the answer included.
    const llm = createTurnContext(log);
    // Before anything can cancel or change it: a stored workflow whose operation was already applied (saving
    // the conversation failed afterwards) ends here, and this message is not acted on.
    const recovered =
      state.status === "active"
        ? await handlerFor(workflows, state.workflow).recover(state.workflow, { log, llm })
        : null;
    const turn = recovered ?? await handleChatMessage(
      request.message,
      state,
      {
        llm,
        route,
        abschlag,
        callback,
        workflows,
        newOperationId,
        log,
        authThrottle: limiter.authThrottle(client),
        ...(req.headers.accept?.includes(STREAM_TYPE) ? { onDraft: draftWriter(res) } : {}),
        ...(interpret === null ? {} : { interpret }),
        ...(converse === null ? {} : { converse }),
        ...(documents === undefined ? {} : { documents }),
      },
      context,
    );
    // Saved only after the turn succeeded; otherwise the previous state and
    // history are kept, so a retried turn reuses the same operationId.
    // Memory is redacted with the credentials of the previous and the resulting state:
    // a value typed or cleared in this turn is covered either way.
    const secrets = [...secretsBefore, ...workflowSecrets(turn.state, workflows)];
    // General memory: a shown answer is appended to the stored context (what it pushes out waits
    // for the summary), then a due summarization runs within the turn's deadline. It cannot fail the turn.
    let general =
      turn.generalExchange === undefined
        ? redactGeneralMemory(record, secrets)
        : appendGeneralMemory(record, turn.generalExchange, secrets);
    if (turn.generalExchange !== undefined) {
      general = await summarizeIfDue(general, {
        summarize,
        call: llm,
        log,
        secrets,
        violates: (text) => outputViolation(text) !== null,
      });
    }
    try {
      await store.set(conversationId, {
        state: turn.state,
        history: appendExchange(record.history, request.message, turn.response.reply, secrets),
        chatContext: general.chatContext,
        summary: general.summary,
        pendingSummary: general.pendingSummary,
      });
    } catch (error) {
      // An applied operation must be reported, not answered with an error that invites a repeat. A workflow
      // left active in the store is recognised as executed on its next turn.
      if (!APPLIED_RESPONSES.has(turn.response.type)) throw error;
      log.error("chat.save_failed", describeError(error));
    }
    log.info("chat.response", {
      type: turn.response.type,
      durationMs: elapsedMs(start),
      ...workflowFields(turn.state, workflows),
    });
    // A requested conversation that no longer exists (expired, or lost with a restart): whatever the
    // client still shows as verified is not.
    const lost = isNew && request.conversationId !== null;
    const account = turn.account ?? (lost ? ({ verified: false } as const) : undefined);
    // Checked against the shared contract, so the body cannot drift from what the frontend parses.
    const body = {
      conversationId,
      ...turn.response,
      ...(account === undefined ? {} : { account }),
    } satisfies ChatApiResponse;
    sendOutcome(res, 200, body);
  } catch (error) {
    // Nothing was stored for this turn: state and history are as before, so the client can resend.
    if (error instanceof AuthThrottledError && !res.headersSent) {
      log.info("chat.auth_throttled", { durationMs: elapsedMs(start), retryAfterSeconds: error.retryAfterSeconds });
      sendTooManyRequests(res, "auth_throttled", error.retryAfterSeconds);
      return;
    }
    const category = llmErrorCategory(error);
    log.error("chat.error", { durationMs: elapsedMs(start), ...describeError(error), llmCategory: category });
    if (category !== null && isTransient(category)) {
      sendOutcome(res, 503, { error: ERROR_MESSAGES.unavailable });
    } else {
      sendOutcome(res, 500, { error: ERROR_MESSAGES.internal });
    }
  } finally {
    // Only the request that took the lock or the turn slot releases it.
    if (lockedId !== null) activeTurns.delete(lockedId);
    if (turnStarted) limiter.endTurn();
  }
}

/** How long GET /health waits for the database. */
const HEALTH_TIMEOUT_MS = 3_000;

async function handleHealth(res: ServerResponse, check: (() => Promise<unknown>) | undefined): Promise<void> {
  if (check === undefined) {
    sendJson(res, 200, { status: "ok" });
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("health check timed out")), HEALTH_TIMEOUT_MS);
    });
    await Promise.race([check(), timeout]);
    sendJson(res, 200, { status: "ok", database: "ok" });
  } catch (error) {
    console.error(JSON.stringify({ time: new Date().toISOString(), event: "health.unavailable", ...describeError(error) }));
    sendJson(res, 503, { status: "unavailable", database: "unavailable" });
  } finally {
    clearTimeout(timer);
  }
}

export type ChatServer = Server & {
  /** Resolves once no request handler is running, also one whose client has gone. */
  whenIdle(): Promise<void>;
};

/**
 * API-only server with the chat route and GET /health. The user-facing UI is the React app
 * in `frontend/`, which reaches this API through the Vite `/api` proxy.
 */
export function createChatServer(dependencies: ChatServerDependencies = {}): ChatServer {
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
    // A custom generator (a test double) does not bring the real summarizer along.
    summarize:
      dependencies.summarize !== undefined
        ? dependencies.summarize
        : dependencies.converse === undefined
          ? (input, call) => summarizeConversation(input, undefined, call)
          : null,
    store: dependencies.store ?? createInMemoryConversationStore(),
    newOperationId: dependencies.newOperationId ?? randomUUID,
    documents: dependencies.documents,
    activeTurns: new Set(),
    limiter: createLimiter(dependencies.limits, dependencies.now),
  };
  const checkHeaders = createHeaderCheck(dependencies.allowedHosts);
  /** Refused before anything is read or counted. Header values are client input and not logged. */
  const reject = (res: ServerResponse, status: number, reason: string) => {
    console.log(JSON.stringify({ time: new Date().toISOString(), event: "request.rejected", reason }));
    sendJson(res, status, { error: ERROR_MESSAGES.invalidRequest });
  };
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const violation = checkHeaders(req.headers);
      if (violation !== null) {
        reject(res, 403, violation);
      } else if (req.method === "POST" && req.url === "/api/chat") {
        if (isJsonContent(req.headers["content-type"])) await handleChat(req, res, resolved);
        else reject(res, 415, "content_type");
      } else if (req.method === "GET" && req.url === "/health") {
        await handleHealth(res, dependencies.checkDatabase);
      } else {
        sendJson(res, 404, { error: ERROR_MESSAGES.notFound });
      }
    } catch (error) {
      // Chat errors are handled in handleChat; this is a last-resort safety net.
      console.error(JSON.stringify({ time: new Date().toISOString(), event: "server.error", ...describeError(error) }));
      if (!res.writableEnded) sendOutcome(res, 500, { error: ERROR_MESSAGES.internal });
    }
  };
  const running = new Set<Promise<void>>();
  const server = createServer((req, res) => {
    const request = handle(req, res).finally(() => running.delete(request));
    running.add(request);
  });
  return Object.assign(server, {
    async whenIdle() {
      while (running.size > 0) await Promise.allSettled(running);
    },
  });
}
